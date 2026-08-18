import { describe, it, expect } from 'vitest';
import {
  extractText,
  classifyUpload,
  extensionOf,
  sanitizeFilename,
  looksBinary,
  ALLOWED_EXTENSIONS,
  MAX_UPLOAD_BYTES,
} from '../server/fileExtract.js';
import { makePdfBuffer, makeDocxBuffer, makeZipBuffer, TEXT_FIXTURES } from './fixtures/make.js';

const buf = (s) => Buffer.from(s, 'utf8');

describe('sanitizeFilename', () => {
  it('keeps only the basename, so a path never reaches the prompt label', () => {
    expect(sanitizeFilename('../../etc/passwd.txt')).toBe('passwd.txt');
    expect(sanitizeFilename('C:\\Users\\me\\notes.md')).toBe('notes.md');
  });

  it('strips control characters', () => {
    expect(sanitizeFilename('no\u0000te\u001bs.txt')).toBe('notes.txt');
  });

  it('falls back to a placeholder rather than an empty label', () => {
    expect(sanitizeFilename('')).toBe('attachment');
    expect(sanitizeFilename(null)).toBe('attachment');
    expect(sanitizeFilename('   ')).toBe('attachment');
  });

  it('clamps a very long name', () => {
    expect(sanitizeFilename(`${'a'.repeat(500)}.txt`).length).toBeLessThanOrEqual(120);
  });
});

describe('extensionOf', () => {
  it('reads the last extension, lowercased', () => {
    expect(extensionOf('Report.FINAL.PDF')).toBe('pdf');
    expect(extensionOf('archive.tar.gz')).toBe('gz');
  });

  it('returns nothing for a dotfile or an extensionless name', () => {
    expect(extensionOf('.gitignore')).toBe('');
    expect(extensionOf('Makefile')).toBe('');
    expect(extensionOf('trailing.')).toBe('');
  });
});

describe('classifyUpload', () => {
  it('accepts the documented families', () => {
    expect(classifyUpload('a.txt')).toMatchObject({ kind: 'text' });
    expect(classifyUpload('a.pdf')).toMatchObject({ kind: 'pdf' });
    expect(classifyUpload('a.docx')).toMatchObject({ kind: 'docx' });
    expect(classifyUpload('a.tex')).toMatchObject({ kind: 'text', fence: 'latex' });
    expect(classifyUpload('a.py')).toMatchObject({ kind: 'text', fence: 'python' });
  });

  it('rejects an unsupported extension and says what is allowed', () => {
    const { error } = classifyUpload('photo.png');
    expect(error.code).toBe('unsupported_type');
    expect(error.message).toContain('.png');
    expect(error.message).toContain('.pdf');
  });

  it('rejects a name with no extension at all', () => {
    expect(classifyUpload('Makefile').error.code).toBe('unsupported_type');
  });

  it('advertises every family in ALLOWED_EXTENSIONS', () => {
    for (const ext of ['txt', 'md', 'csv', 'json', 'js', 'py', 'pdf', 'docx', 'tex']) {
      expect(ALLOWED_EXTENSIONS).toContain(ext);
    }
  });
});

describe('looksBinary', () => {
  it('spots a NUL byte', () => {
    expect(looksBinary(Buffer.from([0x68, 0x00, 0x69]))).toBe(true);
    expect(looksBinary(buf('plain text'))).toBe(false);
  });
});

describe('extractText — plain text and code', () => {
  it.each(Object.keys(TEXT_FIXTURES))('reads %s as text', async (filename) => {
    const result = await extractText({ buffer: buf(TEXT_FIXTURES[filename]), filename });
    expect(result.error).toBeUndefined();
    expect(result.name).toBe(filename);
    expect(result.text).toBe(TEXT_FIXTURES[filename].trim());
  });

  it('keeps LaTeX source intact, math and all', async () => {
    const result = await extractText({ buffer: buf(TEXT_FIXTURES['paper.tex']), filename: 'paper.tex' });
    expect(result.fence).toBe('latex');
    expect(result.text).toContain('e^{i\\pi} + 1 = 0');
  });

  it('normalises CRLF and strips a BOM', async () => {
    const result = await extractText({ buffer: buf('\uFEFFline one\r\nline two\r\n'), filename: 'a.txt' });
    expect(result.text).toBe('line one\nline two');
  });

  it('rejects a binary file wearing a .txt extension', async () => {
    const disguised = Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.from([0x00, 0x01, 0x02])]);
    const result = await extractText({ buffer: disguised, filename: 'sneaky.txt' });
    expect(result.error.code).toBe('not_text');
  });
});

describe('extractText — PDF', () => {
  it('pulls the text layer out of a PDF', async () => {
    const buffer = makePdfBuffer(['Council minutes for Q3.', 'Attendance was full.']);
    const result = await extractText({ buffer, filename: 'minutes.pdf' });

    expect(result.error).toBeUndefined();
    expect(result.kind).toBe('pdf');
    expect(result.text).toContain('Council minutes for Q3.');
    expect(result.text).toContain('Attendance was full.');
    expect(result.bytes).toBe(buffer.length);
  });

  it('reports a corrupt PDF as extraction_failed, not a crash', async () => {
    const result = await extractText({ buffer: buf('%PDF-1.4\nnot really a pdf'), filename: 'broken.pdf' });
    expect(result.error.code).toBe('extraction_failed');
    expect(result.error.message).toContain('broken.pdf');
  });

  it('explains that an image-only PDF needs OCR', async () => {
    // A structurally valid PDF whose single page draws no text at all.
    const result = await extractText({ buffer: makePdfBuffer([]), filename: 'scan.pdf' });
    expect(result.error.code).toBe('extraction_failed');
    expect(result.error.message).toMatch(/OCR/);
  });
});

describe('extractText — docx', () => {
  it('pulls raw text out of a .docx package', async () => {
    const buffer = makeDocxBuffer(['The council convened.', 'It reached a verdict.']);
    const result = await extractText({ buffer, filename: 'report.docx' });

    expect(result.error).toBeUndefined();
    expect(result.kind).toBe('docx');
    expect(result.text).toContain('The council convened.');
    expect(result.text).toContain('It reached a verdict.');
  });

  it('reports a zip that is not a docx as extraction_failed', async () => {
    const buffer = makeZipBuffer([{ name: 'hello.txt', data: buf('not office xml') }]);
    const result = await extractText({ buffer, filename: 'wrong.docx' });
    expect(result.error.code).toBe('extraction_failed');
  });
});

describe('extractText — size and emptiness', () => {
  it('rejects an empty file', async () => {
    const result = await extractText({ buffer: Buffer.alloc(0), filename: 'empty.txt' });
    expect(result.error.code).toBe('empty_file');
  });

  it('rejects a whitespace-only file as unextractable', async () => {
    const result = await extractText({ buffer: buf('   \n\t\n  '), filename: 'blank.txt' });
    expect(result.error.code).toBe('extraction_failed');
  });

  it('rejects a file over the byte cap and names both numbers', async () => {
    const result = await extractText({ buffer: buf('x'.repeat(200)), filename: 'big.txt', maxBytes: 100 });
    expect(result.error.code).toBe('file_too_large');
    expect(result.error.message).toContain('200');
    expect(result.error.message).toContain('100');
  });

  it('accepts a file exactly at the cap', async () => {
    const result = await extractText({ buffer: buf('x'.repeat(100)), filename: 'edge.txt', maxBytes: 100 });
    expect(result.error).toBeUndefined();
  });

  it('defaults the cap to MAX_UPLOAD_BYTES', () => {
    expect(MAX_UPLOAD_BYTES).toBe(10 * 1024 * 1024);
  });
});

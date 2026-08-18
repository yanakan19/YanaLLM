import { describe, it, expect } from 'vitest';
import {
  extractCodeBlocks,
  parseInfoString,
  sanitizePath,
  defaultFileName,
  withFileNames,
} from '../server/codeBlocks.js';

describe('sanitizePath', () => {
  it('keeps a plain relative path', () => {
    expect(sanitizePath('app/main.py')).toBe('app/main.py');
  });

  it('strips traversal and absolute roots', () => {
    expect(sanitizePath('/etc/passwd')).toBe('etc/passwd');
    expect(sanitizePath('../../secret.txt')).toBe('secret.txt');
    expect(sanitizePath('a/../../b/c.py')).toBe('a/b/c.py');
    expect(sanitizePath('C:\\windows\\evil.dll')).toBe('windows/evil.dll');
  });

  it('rejects junk', () => {
    expect(sanitizePath('..')).toBeNull();
    expect(sanitizePath('   ')).toBeNull();
    expect(sanitizePath('some words here.py')).toBeNull();
    expect(sanitizePath(42)).toBeNull();
  });
});

describe('parseInfoString', () => {
  it('reads a bare language tag', () => {
    expect(parseInfoString('python')).toEqual({ rawLanguage: 'python', path: null });
  });

  it('reads path= / file= annotations', () => {
    expect(parseInfoString('python path=app/main.py')).toEqual({ rawLanguage: 'python', path: 'app/main.py' });
    expect(parseInfoString('ts file=src/index.ts')).toEqual({ rawLanguage: 'ts', path: 'src/index.ts' });
  });

  it('reads the lang:path form', () => {
    expect(parseInfoString('cpp:src/main.cpp')).toEqual({ rawLanguage: 'cpp', path: 'src/main.cpp' });
  });

  it('reads a bare trailing path token', () => {
    expect(parseInfoString('go cmd/server/main.go')).toEqual({ rawLanguage: 'go', path: 'cmd/server/main.go' });
  });

  it('treats a lone filename tag as a path, not a language', () => {
    expect(parseInfoString('main.py')).toEqual({ rawLanguage: null, path: 'main.py' });
  });

  it('returns nulls for an empty info string', () => {
    expect(parseInfoString('')).toEqual({ rawLanguage: null, path: null });
  });
});

describe('extractCodeBlocks — basics', () => {
  it('returns no blocks for prose-only text', () => {
    const out = extractCodeBlocks('Just an explanation, no code at all.');
    expect(out.blocks).toEqual([]);
    expect(out.prose).toBe('Just an explanation, no code at all.');
  });

  it('extracts a single block and keeps the surrounding prose', () => {
    const out = extractCodeBlocks('Here is the file.\n\n```python\nprint("hi")\n```\n\nDone.');
    expect(out.blocks).toHaveLength(1);
    expect(out.blocks[0].code).toBe('print("hi")');
    expect(out.blocks[0].language).toBe('python');
    expect(out.blocks[0].unterminated).toBe(false);
    expect(out.prose).toBe('Here is the file.\n\nDone.');
  });

  it('normalises an alias tag to the canonical language id', () => {
    const out = extractCodeBlocks('```py\nx = 1\n```');
    expect(out.blocks[0].language).toBe('python');
    expect(out.blocks[0].rawLanguage).toBe('py');
  });

  it('leaves language null for an unknown tag but keeps the raw one', () => {
    const out = extractCodeBlocks('```brainfuck\n+++.\n```');
    expect(out.blocks[0].language).toBeNull();
    expect(out.blocks[0].rawLanguage).toBe('brainfuck');
  });

  it('handles CRLF input', () => {
    const out = extractCodeBlocks('```python\r\nprint(1)\r\n```\r\n');
    expect(out.blocks[0].code).toBe('print(1)');
  });

  it('handles tilde fences', () => {
    const out = extractCodeBlocks('~~~python\nprint(1)\n~~~');
    expect(out.blocks).toHaveLength(1);
    expect(out.blocks[0].code).toBe('print(1)');
  });

  it('ignores inline code spans', () => {
    const out = extractCodeBlocks('Call `print()` then `len()`.');
    expect(out.blocks).toEqual([]);
  });

  it('de-indents a fence indented up to three spaces', () => {
    const out = extractCodeBlocks('  ```python\n  print(1)\n  ```');
    expect(out.blocks[0].code).toBe('print(1)');
  });
});

describe('extractCodeBlocks — multi-file', () => {
  const answer = [
    'Two files. Dependencies: none beyond the stdlib.',
    '',
    '```python path=app/main.py',
    'from app.util import add',
    'print(add(1, 2))',
    '```',
    '',
    'File: app/util.py',
    '```python',
    'def add(a, b):',
    '    return a + b',
    '```',
  ].join('\n');

  it('extracts each file with its annotated path', () => {
    const { blocks } = extractCodeBlocks(answer);
    expect(blocks.map((b) => b.path)).toEqual(['app/main.py', 'app/util.py']);
    expect(blocks[1].code).toBe('def add(a, b):\n    return a + b');
  });

  it('consumes the "File:" label line rather than leaving it in the prose', () => {
    const { prose } = extractCodeBlocks(answer);
    expect(prose).not.toContain('app/util.py');
    expect(prose).toContain('Dependencies');
  });

  it('picks up a path from a leading comment inside the code', () => {
    const { blocks } = extractCodeBlocks('```typescript\n// src/index.ts\nexport const x = 1;\n```');
    expect(blocks[0].path).toBe('src/index.ts');
  });
});

describe('extractCodeBlocks — nested and malformed', () => {
  it('treats an inner ``` fence as content of a ```` fence', () => {
    const text = '````markdown\nHere is python:\n```python\nprint(1)\n```\n````';
    const { blocks } = extractCodeBlocks(text);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].code).toBe('Here is python:\n```python\nprint(1)\n```');
    expect(blocks[0].unterminated).toBe(false);
  });

  it('flags an unterminated fence and still returns the code', () => {
    const { blocks } = extractCodeBlocks('```python\nprint(1)\nprint(2)');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].unterminated).toBe(true);
    expect(blocks[0].code).toBe('print(1)\nprint(2)');
  });

  it('does not run past the end on an unterminated fence', () => {
    const { blocks } = extractCodeBlocks('```python\na\n```\n```js\nb');
    expect(blocks).toHaveLength(2);
    expect(blocks[0].unterminated).toBe(false);
    expect(blocks[1].unterminated).toBe(true);
  });

  it('handles an empty fence body', () => {
    const { blocks } = extractCodeBlocks('```python\n```');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].code).toBe('');
  });

  it('does not open a fence on a backtick-containing info string', () => {
    const { blocks } = extractCodeBlocks('``` `weird` \nnot a fence\n');
    expect(blocks).toEqual([]);
  });

  it('closes only on a fence at least as long as the opener', () => {
    const { blocks } = extractCodeBlocks('`````python\na\n```\nb\n`````');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].code).toBe('a\n```\nb');
  });

  it('returns empty for non-string input', () => {
    expect(extractCodeBlocks(null)).toEqual({ prose: '', blocks: [] });
    expect(extractCodeBlocks(undefined)).toEqual({ prose: '', blocks: [] });
  });
});

describe('file naming', () => {
  it('falls back to a snippet name using the language extension', () => {
    expect(defaultFileName({ language: 'cpp', path: null }, 0)).toBe('snippet-1.cpp');
    expect(defaultFileName({ language: null, path: null }, 1)).toBe('snippet-2.txt');
  });

  it('prefers the annotated path', () => {
    expect(defaultFileName({ language: 'python', path: 'a/b.py' }, 0)).toBe('a/b.py');
  });

  it('de-duplicates repeated paths so a zip has unique entries', () => {
    const named = withFileNames([
      { language: 'python', path: 'main.py', index: 0 },
      { language: 'python', path: 'main.py', index: 1 },
      { language: 'python', path: 'main.py', index: 2 },
    ]);
    expect(named.map((b) => b.fileName)).toEqual(['main.py', 'main-2.py', 'main-3.py']);
  });
});

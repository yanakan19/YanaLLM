// Turns an uploaded file's bytes into plain text for the council prompt.
//
// Three families, one entry point (`extractText`):
//   - text/code/LaTeX  decoded as UTF-8 directly
//   - .pdf             via unpdf (see the note on the import below)
//   - .docx            via mammoth's raw-text extractor
//
// Nothing here shells out, and neither library pulls a native binary: the
// deploy image is node:20-slim and must stay installable with a plain
// `npm ci` on any platform.

/** Largest single file accepted, in bytes. */
export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES) || 10 * 1024 * 1024;

/** Largest number of files accepted in one /api/upload request, and the most
 *  upload ids /api/chat will take on one question. */
export const MAX_UPLOAD_FILES = Number(process.env.MAX_UPLOAD_FILES) || 5;

/** Longest filename we will echo back / label a prompt block with. */
export const MAX_FILENAME_CHARS = 120;

/**
 * Extension → { kind, fence } where `kind` picks the extractor and `fence`
 * is the language hint used when the content is inlined into the prompt.
 *
 * Extension-based on purpose: a browser's `file.type` for a .md or a .tex is
 * routinely empty or wrong, and for anything code-shaped it is a coin flip,
 * so trusting it would reject valid files and admit invalid ones. The bytes
 * are still checked (see `looksBinary`) before we call anything text.
 */
const EXTENSIONS = new Map(
  Object.entries({
    // Documents / data
    txt: { kind: 'text', fence: 'text' },
    md: { kind: 'text', fence: 'markdown' },
    markdown: { kind: 'text', fence: 'markdown' },
    rst: { kind: 'text', fence: 'rst' },
    log: { kind: 'text', fence: 'text' },
    csv: { kind: 'text', fence: 'csv' },
    tsv: { kind: 'text', fence: 'tsv' },
    json: { kind: 'text', fence: 'json' },
    jsonl: { kind: 'text', fence: 'json' },
    yaml: { kind: 'text', fence: 'yaml' },
    yml: { kind: 'text', fence: 'yaml' },
    toml: { kind: 'text', fence: 'toml' },
    ini: { kind: 'text', fence: 'ini' },
    xml: { kind: 'text', fence: 'xml' },
    html: { kind: 'text', fence: 'html' },
    htm: { kind: 'text', fence: 'html' },
    // LaTeX — parsed as plain text, which is all a model needs to read it.
    tex: { kind: 'text', fence: 'latex' },
    sty: { kind: 'text', fence: 'latex' },
    cls: { kind: 'text', fence: 'latex' },
    bib: { kind: 'text', fence: 'bibtex' },
    // Code
    js: { kind: 'text', fence: 'javascript' },
    mjs: { kind: 'text', fence: 'javascript' },
    cjs: { kind: 'text', fence: 'javascript' },
    jsx: { kind: 'text', fence: 'jsx' },
    ts: { kind: 'text', fence: 'typescript' },
    tsx: { kind: 'text', fence: 'tsx' },
    py: { kind: 'text', fence: 'python' },
    rb: { kind: 'text', fence: 'ruby' },
    go: { kind: 'text', fence: 'go' },
    rs: { kind: 'text', fence: 'rust' },
    java: { kind: 'text', fence: 'java' },
    kt: { kind: 'text', fence: 'kotlin' },
    swift: { kind: 'text', fence: 'swift' },
    c: { kind: 'text', fence: 'c' },
    h: { kind: 'text', fence: 'c' },
    cpp: { kind: 'text', fence: 'cpp' },
    cc: { kind: 'text', fence: 'cpp' },
    hpp: { kind: 'text', fence: 'cpp' },
    cs: { kind: 'text', fence: 'csharp' },
    php: { kind: 'text', fence: 'php' },
    sh: { kind: 'text', fence: 'bash' },
    bash: { kind: 'text', fence: 'bash' },
    zsh: { kind: 'text', fence: 'bash' },
    sql: { kind: 'text', fence: 'sql' },
    css: { kind: 'text', fence: 'css' },
    scss: { kind: 'text', fence: 'scss' },
    lua: { kind: 'text', fence: 'lua' },
    pl: { kind: 'text', fence: 'perl' },
    r: { kind: 'text', fence: 'r' },
    // Binary formats with a text layer
    pdf: { kind: 'pdf', fence: 'text' },
    docx: { kind: 'docx', fence: 'text' },
  }),
);

/** Sorted list for error messages and the UI's `accept` attribute. */
export const ALLOWED_EXTENSIONS = Object.freeze([...EXTENSIONS.keys()].sort());

/** Stable machine-readable upload failure codes (mirrors ErrorCodes style). */
export const UploadErrorCodes = Object.freeze({
  UNSUPPORTED_TYPE: 'unsupported_type',
  FILE_TOO_LARGE: 'file_too_large',
  EMPTY_FILE: 'empty_file',
  NOT_TEXT: 'not_text',
  EXTRACTION_FAILED: 'extraction_failed',
});

class UploadError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'UploadError';
    this.code = code;
  }
}

/** Strips any path the browser sent and clamps the length. */
export function sanitizeFilename(name) {
  const base = String(name ?? '')
    .split(/[\\/]/)
    .pop()
    // Control characters in a name end up in the prompt label and in JSON
    // the UI renders; there is no legitimate reason for one to be there.
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  if (!base) return 'attachment';
  return base.length > MAX_FILENAME_CHARS ? `${base.slice(0, MAX_FILENAME_CHARS - 1)}…` : base;
}

export function extensionOf(name) {
  const base = sanitizeFilename(name);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/**
 * Decides whether a filename is acceptable at all.
 * @returns {{ kind: string, fence: string, extension: string } | { error: { code, message } }}
 */
export function classifyUpload(name) {
  const extension = extensionOf(name);
  const hit = EXTENSIONS.get(extension);
  if (!hit) {
    return {
      error: {
        code: UploadErrorCodes.UNSUPPORTED_TYPE,
        message: extension
          ? `.${extension} files are not supported. Allowed: ${ALLOWED_EXTENSIONS.map((e) => `.${e}`).join(', ')}.`
          : `"${sanitizeFilename(name)}" has no file extension, so its type can't be determined.`,
      },
    };
  }
  return { kind: hit.kind, fence: hit.fence, extension };
}

/**
 * True when a buffer that claims to be text plainly isn't. A NUL byte is the
 * giveaway — no UTF-8 text file contains one — and it is the cheap way to
 * catch a renamed .zip/.png before its bytes are pasted into 28 prompts.
 */
export function looksBinary(buffer) {
  const window = buffer.subarray(0, 8192);
  return window.includes(0x00);
}

/** Normalises line endings and strips a UTF-8 BOM. */
function normalizeText(text) {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

async function extractPdf(buffer, name) {
  // unpdf over pdf-parse or a raw pdfjs-dist dependency, on purpose:
  //   - pdf-parse@1 wraps a 2018 fork of pdf.js and has had no release
  //     since; its entry point also runs a debug branch that reads a file
  //     from its own test/ directory when imported as ESM, which throws.
  //   - pdf-parse@2 fixed that but took a dependency on @napi-rs/canvas —
  //     a native binary, which this project will not ship.
  //   - pdfjs-dist itself works, but installs ~37MB (every build variant,
  //     worker bundles, source maps, standard fonts) for one text call.
  // unpdf is a maintained, zero-dependency serverless repackaging of the
  // same Mozilla pdf.js text layer at ~2.6MB, with @napi-rs/canvas only as
  // an OPTIONAL peer for image rendering, which we never do.
  const { getDocumentProxy, extractText: extractPdfText } = await import('unpdf');
  try {
    const doc = await getDocumentProxy(new Uint8Array(buffer));
    const { text } = await extractPdfText(doc, { mergePages: true });
    return typeof text === 'string' ? text : String(text ?? '');
  } catch (err) {
    throw new UploadError(
      UploadErrorCodes.EXTRACTION_FAILED,
      `"${name}" could not be read as a PDF (${String(err?.message ?? err).slice(0, 200)}).`,
    );
  }
}

async function extractDocx(buffer, name) {
  const mammoth = (await import('mammoth')).default ?? (await import('mammoth'));
  try {
    const { value } = await mammoth.extractRawText({ buffer });
    return typeof value === 'string' ? value : '';
  } catch (err) {
    throw new UploadError(
      UploadErrorCodes.EXTRACTION_FAILED,
      `"${name}" could not be read as a .docx (${String(err?.message ?? err).slice(0, 200)}).`,
    );
  }
}

/**
 * Validates one uploaded file and extracts its text.
 *
 * Never throws for an expected user error: those come back as
 * `{ error: { code, message } }` so the route can map them onto a 4xx the
 * same way validateChatRequest does. Only a genuine bug escapes.
 *
 * @param {{ buffer: Buffer, filename: string, maxBytes?: number }} file
 * @returns {Promise<{ name, kind, fence, bytes, text } | { error: { code, message } }>}
 */
export async function extractText({ buffer, filename, maxBytes = MAX_UPLOAD_BYTES }) {
  const name = sanitizeFilename(filename);
  const classified = classifyUpload(name);
  if (classified.error) return classified;

  if (!buffer || buffer.length === 0) {
    return { error: { code: UploadErrorCodes.EMPTY_FILE, message: `"${name}" is empty.` } };
  }
  if (buffer.length > maxBytes) {
    return {
      error: {
        code: UploadErrorCodes.FILE_TOO_LARGE,
        message: `"${name}" is ${buffer.length} bytes; the limit is ${maxBytes} bytes.`,
      },
    };
  }

  try {
    let text;
    if (classified.kind === 'pdf') {
      text = await extractPdf(buffer, name);
    } else if (classified.kind === 'docx') {
      text = await extractDocx(buffer, name);
    } else {
      if (looksBinary(buffer)) {
        return {
          error: {
            code: UploadErrorCodes.NOT_TEXT,
            message: `"${name}" looks like a binary file rather than text, despite its extension.`,
          },
        };
      }
      text = buffer.toString('utf8');
    }

    const normalized = normalizeText(text).trim();
    if (!normalized) {
      return {
        error: {
          code: UploadErrorCodes.EXTRACTION_FAILED,
          message:
            classified.kind === 'pdf'
              ? `No text could be extracted from "${name}". Scanned/image-only PDFs need OCR, which this app does not do.`
              : `No text could be extracted from "${name}".`,
        },
      };
    }

    return {
      name,
      kind: classified.kind,
      fence: classified.fence,
      extension: classified.extension,
      bytes: buffer.length,
      text: normalized,
    };
  } catch (err) {
    if (err instanceof UploadError) return { error: { code: err.code, message: err.message } };
    throw err;
  }
}

// Fenced-code-block extraction for code mode.
//
// DOM-free and dependency-free on purpose: this runs in Node (so the server
// can return a structured file list alongside the prose) and is directly
// unit-testable without jsdom.
//
// The fence rules follow CommonMark closely enough for real model output:
//   * a fence opens with 3+ backticks or 3+ tildes, indented at most 3 spaces;
//   * it closes on a line of the SAME character, at least as long, with
//     nothing after it — which is what makes nesting work (a ````-fenced
//     block can contain ``` fences verbatim);
//   * an unterminated fence at end of input still yields a block, flagged.

import { normalizeLanguage, extensionFor } from './codeMode.js';

const OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const MAX_PATH_LEN = 200;

/**
 * Make a model-supplied path safe to use as a download filename or a zip
 * entry name. Absolute paths, drive letters, `..` traversal and control
 * characters are all removed; returns null if nothing usable is left.
 */
export function sanitizePath(raw) {
  if (typeof raw !== 'string') return null;
  let p = raw.trim().replace(/^[`'"*<(\[]+/, '').replace(/[`'"*>)\]:,.]+$/, '');
  if (!p) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(p)) return null;
  p = p.replace(/\\/g, '/');
  p = p.replace(/^[a-zA-Z]:/, ''); // windows drive
  const parts = p
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..');
  if (parts.length === 0) return null;
  const joined = parts.join('/');
  if (joined.length > MAX_PATH_LEN) return null;
  // A path has to at least look like a filename, not a sentence.
  if (/\s/.test(joined)) return null;
  return joined;
}

/**
 * Parse a fence info string (`python path=app/main.py`) into a language tag
 * and an optional path.
 */
export function parseInfoString(info) {
  const raw = (info ?? '').trim();
  if (!raw) return { rawLanguage: null, path: null };

  const tokens = raw.split(/\s+/).filter(Boolean);
  let first = tokens.shift() ?? '';
  let path = null;

  // ```python:app/main.py  and  ```python,app/main.py
  const split = first.match(/^([A-Za-z0-9+#._-]+)[:,](.+)$/);
  if (split) {
    first = split[1];
    path = sanitizePath(split[2]);
  }

  for (const token of tokens) {
    const kv = token.match(/^(?:path|file|filename|name|title)\s*[:=]\s*(.+)$/i);
    if (kv) {
      path = sanitizePath(kv[1]) ?? path;
      continue;
    }
    // A bare token that looks like a path: `app/main.py`, `main.py`
    if (!path && /[/.]/.test(token) && !/^[.]+$/.test(token)) {
      path = sanitizePath(token);
    }
  }

  // `first` may itself be a bare path when the fence carries no language.
  const rawLanguage = /^[A-Za-z0-9+#._-]+$/.test(first) ? first : null;
  if (rawLanguage && !normalizeLanguage(rawLanguage) && /\.[A-Za-z0-9]+$/.test(rawLanguage) && !path) {
    return { rawLanguage: null, path: sanitizePath(rawLanguage) };
  }
  return { rawLanguage: rawLanguage || null, path };
}

const LABELLED_PATH_RE = /(?:^|\W)(?:file|path|filename)\s*[:=]\s*[`'"*]*([^\s`'"*]+)/i;
const BARE_PATH_LINE_RE = /^[`*_\s]*([\w./-]+\.[A-Za-z0-9]{1,8})[`*_:\s]*$/;

/** Look just above a fence for `File: app/main.py` or a lone `app/main.py`. */
function pathFromPrecedingLines(lines, fenceIndex) {
  for (let i = fenceIndex - 1, seen = 0; i >= 0 && seen < 3; i -= 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    seen += 1;
    const labelled = line.match(LABELLED_PATH_RE);
    if (labelled) {
      const p = sanitizePath(labelled[1]);
      if (p) return p;
    }
    const bare = line.match(BARE_PATH_LINE_RE);
    if (bare) {
      const p = sanitizePath(bare[1]);
      if (p) return p;
    }
    // Anything else that is real prose stops the search after this line.
    if (line.trim().length > 0 && !labelled && !bare) return null;
  }
  return null;
}

const COMMENT_PATH_RE = /^\s*(?:\/\/|#|--|;|\/\*|<!--)\s*(?:file|path|filename)?\s*[:=]?\s*([\w./-]+\.[A-Za-z0-9]{1,8})\s*(?:\*\/|-->)?\s*$/i;

/** First line of the code being `# app/main.py` is a very common convention. */
function pathFromLeadingComment(code) {
  const firstLine = code.split('\n', 1)[0] ?? '';
  const m = firstLine.match(COMMENT_PATH_RE);
  if (!m) return null;
  return sanitizePath(m[1]);
}

/**
 * Extract every fenced code block from `text`.
 *
 * @returns {{ prose: string, blocks: Array<{
 *   index: number, language: string|null, rawLanguage: string|null,
 *   path: string|null, code: string, unterminated: boolean, fence: string
 * }> }}
 * `language` is a canonical allowlist id, or null when the fence carried no
 * tag or an unrecognised one (`rawLanguage` keeps whatever was written).
 */
export function extractCodeBlocks(text) {
  if (typeof text !== 'string' || !text) return { prose: '', blocks: [] };

  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  const proseLines = [];

  let i = 0;
  while (i < lines.length) {
    const open = lines[i].match(OPEN_RE);
    // A backtick fence's info string may not contain a backtick (CommonMark);
    // that rule is what keeps inline `code` spans from opening a fence.
    if (!open || (open[2][0] === '`' && open[3].includes('`'))) {
      proseLines.push(lines[i]);
      i += 1;
      continue;
    }

    const [, indent, fence, info] = open;
    const fenceChar = fence[0];
    const fenceLen = fence.length;
    const closeRe = new RegExp(`^ {0,3}\\${fenceChar}{${fenceLen},}\\s*$`);

    const body = [];
    let j = i + 1;
    let unterminated = true;
    for (; j < lines.length; j += 1) {
      if (closeRe.test(lines[j])) {
        unterminated = false;
        break;
      }
      body.push(stripIndent(lines[j], indent.length));
    }

    const code = body.join('\n');
    const { rawLanguage, path: infoPath } = parseInfoString(info);
    const path = infoPath ?? pathFromPrecedingLines(lines, i) ?? pathFromLeadingComment(code);

    blocks.push({
      index: blocks.length,
      language: normalizeLanguage(rawLanguage),
      rawLanguage,
      path,
      code,
      unterminated,
      fence,
    });

    // Drop a `File: x` / bare-path line that was consumed as this block's path.
    if (!infoPath && path && proseLines.length) {
      const last = proseLines[proseLines.length - 1];
      if (last.includes(path.split('/').pop())) proseLines.pop();
    }

    i = unterminated ? lines.length : j + 1;
  }

  const prose = proseLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { prose, blocks };
}

function stripIndent(line, n) {
  let k = 0;
  while (k < n && line[k] === ' ') k += 1;
  return line.slice(k);
}

/**
 * A filename for a block that carried no path annotation. Stable for a given
 * (block, index) so the UI and any zip agree.
 */
export function defaultFileName(block, index = block?.index ?? 0) {
  if (block?.path) return block.path;
  const ext = block?.language ? extensionFor(block.language) : 'txt';
  return `snippet-${index + 1}.${ext}`;
}

/**
 * Give every block a unique, safe filename — model answers routinely repeat
 * the same path, and a zip with duplicate entries is a bad time.
 */
export function withFileNames(blocks) {
  const used = new Set();
  return blocks.map((b, i) => {
    let name = defaultFileName(b, i);
    if (used.has(name)) {
      const dot = name.lastIndexOf('.');
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let n = 2;
      while (used.has(`${stem}-${n}${ext}`)) n += 1;
      name = `${stem}-${n}${ext}`;
    }
    used.add(name);
    return { ...b, fileName: name };
  });
}

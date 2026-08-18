import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseIgnoreRules, isIgnored } from './ignore.js';

// Walks an ingested tree and turns it into two artefacts:
//   - a MANIFEST: one record per indexed file (path, size, language, lines)
//   - an INVERTED INDEX over line-range chunks, used for retrieval
//
// There are no embeddings here, on purpose. v1 stays deterministic, has no
// upstream dependency, costs nothing per query, and is trivially testable.
// The tradeoff is stated plainly in the README: this finds files that share
// WORDS with your question, not files that share MEANING.

export const DEFAULT_EXCLUDE_DIRS = Object.freeze([
  '.git', 'node_modules', '.svn', '.hg', 'vendor', 'bower_components',
  'dist', 'build', 'out', 'target', '.next', '.nuxt', '.output', '.turbo',
  '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', '.tox',
  'coverage', '.nyc_output', '.gradle', '.idea', '.vscode', '.cache',
  'Pods', 'DerivedData', '.terraform', '.serverless',
]);

// Extensions we refuse before even opening the file. The null-byte sniff below
// is the real backstop — this list just avoids reading a 20MB video to learn
// that it is a video.
export const BINARY_EXTENSIONS = Object.freeze(new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.tiff', '.tif', '.avif', '.heic',
  '.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac',
  '.mp4', '.mov', '.avi', '.mkv', '.webm', '.wmv',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.jar', '.war',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.obj', '.class', '.pyc', '.pyo',
  '.wasm', '.node', '.db', '.sqlite', '.sqlite3', '.mdb',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.psd', '.ai', '.sketch', '.fig', '.blend', '.dmg', '.iso', '.img',
  '.lock', // huge, low-signal, and almost never what a question is about
]));

const LANGUAGES = Object.freeze({
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.py': 'python', '.rb': 'ruby', '.go': 'go', '.rs': 'rust', '.java': 'java',
  '.kt': 'kotlin', '.kts': 'kotlin', '.swift': 'swift', '.m': 'objective-c', '.mm': 'objective-c',
  '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp',
  '.cs': 'csharp', '.php': 'php', '.pl': 'perl', '.lua': 'lua', '.r': 'r', '.jl': 'julia',
  '.scala': 'scala', '.clj': 'clojure', '.ex': 'elixir', '.exs': 'elixir', '.erl': 'erlang',
  '.hs': 'haskell', '.ml': 'ocaml', '.dart': 'dart', '.sh': 'shell', '.bash': 'shell',
  '.zsh': 'shell', '.fish': 'shell', '.ps1': 'powershell', '.sql': 'sql',
  '.html': 'html', '.htm': 'html', '.css': 'css', '.scss': 'scss', '.sass': 'sass', '.less': 'less',
  '.vue': 'vue', '.svelte': 'svelte', '.astro': 'astro',
  '.json': 'json', '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'toml', '.xml': 'xml', '.ini': 'ini',
  '.md': 'markdown', '.markdown': 'markdown', '.rst': 'restructuredtext', '.txt': 'text',
  '.tf': 'terraform', '.proto': 'protobuf', '.graphql': 'graphql', '.gql': 'graphql',
  '.dockerfile': 'dockerfile', '.makefile': 'makefile', '.cmake': 'cmake', '.gradle': 'gradle',
});

const NAMED_FILES = Object.freeze({
  dockerfile: 'dockerfile', makefile: 'makefile', rakefile: 'ruby', gemfile: 'ruby',
  procfile: 'text', 'cargo.toml': 'toml', 'go.mod': 'go',
});

export function languageFor(relPath) {
  const base = path.basename(relPath).toLowerCase();
  if (NAMED_FILES[base]) return NAMED_FILES[base];
  const ext = path.extname(base);
  return LANGUAGES[ext] ?? 'text';
}

export function hasBinaryExtension(relPath) {
  return BINARY_EXTENSIONS.has(path.extname(relPath).toLowerCase());
}

/**
 * The real binary test: a NUL byte in the first few KB. Extension lists always
 * miss something (a `.dat`, an extensionless compiled blob), and feeding binary
 * bytes into the index poisons it with garbage tokens and wastes the budget.
 */
export function looksBinary(buffer, sniffBytes = 8192) {
  const window = buffer.subarray(0, Math.min(buffer.length, sniffBytes));
  for (let i = 0; i < window.length; i += 1) {
    if (window[i] === 0) return true;
  }
  return false;
}

export const WALK_DEFAULTS = Object.freeze({
  maxFileBytes: Number(process.env.WORKSPACE_MAX_FILE_BYTES) || 256 * 1024,
  maxFiles: Number(process.env.WORKSPACE_MAX_FILES) || 4000,
  maxTotalBytes: Number(process.env.WORKSPACE_MAX_INDEX_BYTES) || 24 * 1024 * 1024,
  chunkLines: Number(process.env.WORKSPACE_CHUNK_LINES) || 60,
});

/**
 * Walks `root`, returning `{ files, skipped, stats }`.
 * `files` records carry `content`, so the caller owns the memory budget —
 * maxTotalBytes stops the walk rather than silently truncating.
 */
export async function walkTree(root, options = {}) {
  const opts = { ...WALK_DEFAULTS, ...options };
  const excludeDirs = new Set(opts.excludeDirs ?? DEFAULT_EXCLUDE_DIRS);

  let ignoreRules = [];
  try {
    ignoreRules = parseIgnoreRules(await readFile(path.join(root, '.gitignore'), 'utf8'));
  } catch {
    // No .gitignore is the common case for uploads; our own excludes still apply.
  }

  const files = [];
  const skipped = { binary: 0, tooLarge: 0, ignored: 0, unreadable: 0 };
  let totalBytes = 0;
  let budgetExhausted = false;

  async function visit(dirAbs, dirRel) {
    if (budgetExhausted) return;
    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      skipped.unreadable += 1;
      return;
    }
    // Sorted so a manifest is reproducible across runs and platforms — the
    // tests depend on that, and so does anyone diffing two ingests.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (budgetExhausted || files.length >= opts.maxFiles) {
        budgetExhausted = true;
        return;
      }
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      const abs = path.join(dirAbs, entry.name);

      // Symlinks are never followed: a link to / would walk the whole host
      // filesystem into the index, and a link out of the tree defeats the
      // containment the extractor and the temp-dir clone give us.
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (excludeDirs.has(entry.name)) continue;
        if (isIgnored(rel, ignoreRules, { isDir: true })) {
          skipped.ignored += 1;
          continue;
        }
        await visit(abs, rel);
        continue;
      }
      if (!entry.isFile()) continue;

      if (isIgnored(rel, ignoreRules, { isDir: false })) {
        skipped.ignored += 1;
        continue;
      }
      if (hasBinaryExtension(rel)) {
        skipped.binary += 1;
        continue;
      }

      let info;
      try {
        info = await stat(abs);
      } catch {
        skipped.unreadable += 1;
        continue;
      }
      if (info.size > opts.maxFileBytes) {
        skipped.tooLarge += 1;
        continue;
      }
      if (totalBytes + info.size > opts.maxTotalBytes) {
        budgetExhausted = true;
        return;
      }

      let buffer;
      try {
        buffer = await readFile(abs);
      } catch {
        skipped.unreadable += 1;
        continue;
      }
      if (looksBinary(buffer)) {
        skipped.binary += 1;
        continue;
      }

      const content = buffer.toString('utf8');
      totalBytes += buffer.byteLength;
      files.push({
        path: rel,
        bytes: buffer.byteLength,
        language: languageFor(rel),
        lines: content.length === 0 ? 0 : content.split('\n').length,
        content,
      });
    }
  }

  await visit(root, '');
  return { files, skipped, stats: { totalBytes, fileCount: files.length, budgetExhausted } };
}

// Identifiers, not words. `getUserById` has to be findable by a question that
// says "user" or "by id", so camelCase and snake_case are split and BOTH the
// whole identifier and its parts are indexed.
export function tokenize(text) {
  const tokens = [];
  const rawWords = String(text).split(/[^A-Za-z0-9_$]+/);
  for (const word of rawWords) {
    if (!word) continue;
    const lower = word.toLowerCase();
    if (lower.length >= 2 && lower.length <= 64) tokens.push(lower);
    // Split identifiers into their parts as well.
    const parts = word
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/[^A-Za-z0-9]+/);
    if (parts.length > 1 || parts[0] !== word) {
      for (const part of parts) {
        const p = part.toLowerCase();
        if (p.length >= 2 && p.length <= 64 && p !== lower) tokens.push(p);
      }
    }
  }
  return tokens;
}

// Words that appear in nearly every source file carry no retrieval signal, and
// leaving them in lets a question full of glue words match everything equally.
const STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'has', 'had', 'was', 'were',
  'this', 'that', 'with', 'from', 'they', 'them', 'their', 'there', 'then', 'than', 'what', 'when',
  'how', 'why', 'who', 'does', 'did', 'do', 'is', 'it', 'its', 'in', 'on', 'of', 'to', 'a', 'an',
  'be', 'by', 'or', 'if', 'as', 'at', 'we', 'us', 'our', 'me', 'my', 'i', 'so', 'up', 'out', 'get',
  'into', 'about', 'would', 'could', 'should', 'will', 'have', 'been', 'being', 'where', 'which',
]);

export function queryTokens(question) {
  return [...new Set(tokenize(question).filter((t) => !STOPWORDS.has(t)))];
}

/** Splits a file into fixed line-range chunks so retrieval can cite line numbers. */
export function chunkFile(file, chunkLines) {
  const lines = file.content.split('\n');
  const chunks = [];
  for (let start = 0; start < Math.max(lines.length, 1); start += chunkLines) {
    const slice = lines.slice(start, start + chunkLines);
    if (slice.length === 0) break;
    chunks.push({
      path: file.path,
      language: file.language,
      startLine: start + 1,
      endLine: start + slice.length,
      text: slice.join('\n'),
    });
  }
  return chunks;
}

/**
 * Builds the inverted index.
 *
 * Shape: `postings: Map<token, Map<chunkId, termFrequency>>`, plus per-chunk
 * length for length-normalised scoring and per-token document frequency for
 * idf. A path token index is kept separately so "where is the rate limiter"
 * can hit `server/rateLimit.js` on its NAME even if the word never appears in
 * the body.
 */
export function buildIndex(files, options = {}) {
  const chunkLines = options.chunkLines ?? WALK_DEFAULTS.chunkLines;
  const chunks = [];
  const postings = new Map();
  const pathPostings = new Map();

  for (const file of files) {
    const pathTokens = new Set(tokenize(file.path));
    for (const token of pathTokens) {
      if (!pathPostings.has(token)) pathPostings.set(token, new Set());
      pathPostings.get(token).add(file.path);
    }

    for (const chunk of chunkFile(file, chunkLines)) {
      const id = chunks.length;
      const counts = new Map();
      const tokens = tokenize(chunk.text);
      for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);

      chunks.push({ ...chunk, id, tokenCount: tokens.length });
      for (const [token, tf] of counts) {
        if (!postings.has(token)) postings.set(token, new Map());
        postings.get(token).set(id, tf);
      }
    }
  }

  const avgChunkTokens = chunks.length === 0 ? 1 : chunks.reduce((s, c) => s + c.tokenCount, 0) / chunks.length || 1;

  return {
    chunks,
    postings,
    pathPostings,
    avgChunkTokens,
    manifest: files.map((f) => ({ path: f.path, bytes: f.bytes, language: f.language, lines: f.lines })),
    fileContents: new Map(files.map((f) => [f.path, f.content])),
  };
}

/** Rough in-memory footprint of an index, used by the registry's byte budget. */
export function estimateIndexBytes(index) {
  let bytes = 0;
  for (const content of index.fileContents.values()) bytes += Buffer.byteLength(content, 'utf8');
  // Postings are integers keyed by short strings; ~48 bytes per entry is a
  // deliberately pessimistic estimate so the budget errs toward evicting early.
  for (const map of index.postings.values()) bytes += 48 * map.size;
  return bytes;
}

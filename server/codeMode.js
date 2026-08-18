// Code mode: the language allowlist, the code-specialised system prompt, and
// the small facts about each language the rest of the app needs (file
// extension for downloads, import/include shape for the scoring heuristics,
// Prism grammar id for the frontend highlighter).
//
// SCOPE BOUNDARY — this module helps the council WRITE code. Nothing here (or
// anywhere else in this app) executes, compiles, lints or otherwise runs
// model-generated code. See the README "Code mode" section.

/**
 * The allowlist. Keys are the canonical language ids used everywhere else
 * (API, scoring, frontend). Anything not in here is rejected with a 4xx
 * rather than being quietly passed through to the models.
 */
export const CODE_LANGUAGES = {
  python: {
    label: 'Python',
    ext: 'py',
    prism: 'python',
    aliases: ['py', 'python3'],
    // Used by the `imports` heuristic — a rough "does this look like a real
    // file of this language" signal, not a parser.
    importPatterns: [/^\s*import\s+\w/m, /^\s*from\s+[\w.]+\s+import\s/m],
  },
  javascript: {
    label: 'JavaScript',
    ext: 'js',
    prism: 'javascript',
    aliases: ['js', 'node', 'mjs'],
    importPatterns: [/^\s*import\s.+from\s/m, /\brequire\(\s*['"]/],
  },
  typescript: {
    label: 'TypeScript',
    ext: 'ts',
    prism: 'typescript',
    aliases: ['ts'],
    importPatterns: [/^\s*import\s.+from\s/m, /^\s*import\s+type\s/m, /\brequire\(\s*['"]/],
  },
  tsx: {
    label: 'TypeScript (JSX)',
    ext: 'tsx',
    prism: 'tsx',
    aliases: ['typescriptreact'],
    importPatterns: [/^\s*import\s.+from\s/m],
  },
  jsx: {
    label: 'JavaScript (JSX)',
    ext: 'jsx',
    prism: 'jsx',
    aliases: ['javascriptreact'],
    importPatterns: [/^\s*import\s.+from\s/m],
  },
  cpp: {
    label: 'C++',
    ext: 'cpp',
    prism: 'cpp',
    aliases: ['c++', 'cxx', 'cc', 'hpp'],
    importPatterns: [/^\s*#include\s*[<"]/m],
  },
  c: {
    label: 'C',
    ext: 'c',
    prism: 'c',
    aliases: ['h'],
    importPatterns: [/^\s*#include\s*[<"]/m],
  },
  csharp: {
    label: 'C#',
    ext: 'cs',
    prism: 'csharp',
    aliases: ['c#', 'cs', 'dotnet'],
    importPatterns: [/^\s*using\s+[\w.]+\s*;/m],
  },
  java: {
    label: 'Java',
    ext: 'java',
    prism: 'java',
    aliases: [],
    importPatterns: [/^\s*import\s+[\w.]+\s*;/m],
  },
  go: {
    label: 'Go',
    ext: 'go',
    prism: 'go',
    aliases: ['golang'],
    importPatterns: [/^\s*import\s+[("]/m],
  },
  rust: {
    label: 'Rust',
    ext: 'rs',
    prism: 'rust',
    aliases: ['rs'],
    importPatterns: [/^\s*use\s+[\w:]+/m, /^\s*extern\s+crate\s/m],
  },
  ruby: {
    label: 'Ruby',
    ext: 'rb',
    prism: 'ruby',
    aliases: ['rb'],
    importPatterns: [/^\s*require(_relative)?\s+['"]/m],
  },
  php: {
    label: 'PHP',
    ext: 'php',
    prism: 'php',
    aliases: [],
    importPatterns: [/^\s*(use|require|include)(_once)?\s/m],
  },
  kotlin: {
    label: 'Kotlin',
    ext: 'kt',
    prism: 'kotlin',
    aliases: ['kt'],
    importPatterns: [/^\s*import\s+[\w.]+/m],
  },
  swift: {
    label: 'Swift',
    ext: 'swift',
    prism: 'swift',
    aliases: [],
    importPatterns: [/^\s*import\s+\w/m],
  },
  bash: {
    label: 'Bash / shell',
    ext: 'sh',
    prism: 'bash',
    aliases: ['sh', 'shell', 'zsh'],
    importPatterns: [/^\s*#!\s*\/.*sh/m, /^\s*source\s+/m, /^\s*\.\s+\S+/m],
  },
  sql: {
    label: 'SQL',
    ext: 'sql',
    prism: 'sql',
    aliases: [],
    // SQL has no imports; the heuristic falls back to "has statements".
    importPatterns: [/\b(create|select|insert|update|with)\b/i],
  },
  html: {
    label: 'HTML',
    ext: 'html',
    prism: 'markup',
    aliases: ['htm'],
    importPatterns: [/<(!doctype|html|script|link)\b/i],
  },
  css: {
    label: 'CSS',
    ext: 'css',
    prism: 'css',
    aliases: [],
    importPatterns: [/@(import|media|font-face)\b/],
  },
  json: {
    label: 'JSON',
    ext: 'json',
    prism: 'json',
    aliases: [],
    importPatterns: [/^\s*[[{]/],
  },
  yaml: {
    label: 'YAML',
    ext: 'yaml',
    prism: 'yaml',
    aliases: ['yml'],
    importPatterns: [/^\s*\w[\w-]*\s*:/m],
  },
};

/** Canonical ids, sorted — the allowlist as the API and UI see it. */
export const CODE_LANGUAGE_IDS = Object.keys(CODE_LANGUAGES).sort();

const ALIAS_TO_ID = (() => {
  const map = new Map();
  for (const [id, spec] of Object.entries(CODE_LANGUAGES)) {
    map.set(id, id);
    for (const alias of spec.aliases) map.set(alias, id);
  }
  return map;
})();

/**
 * Resolve a user- or model-supplied language string to a canonical id.
 * Returns null for anything not on the allowlist — callers decide whether
 * that is a 4xx (the request's `language`) or just "unknown tag" (a fence
 * tag inside a model answer).
 */
export function normalizeLanguage(input) {
  if (typeof input !== 'string') return null;
  const key = input.trim().toLowerCase();
  if (!key) return null;
  return ALIAS_TO_ID.get(key) ?? null;
}

/** File extension for a canonical id (falls back to .txt). */
export function extensionFor(languageId) {
  return CODE_LANGUAGES[languageId]?.ext ?? 'txt';
}

/** Language metadata for the frontend picker + highlighter. */
export function codeLanguageCatalog() {
  return CODE_LANGUAGE_IDS.map((id) => ({
    id,
    label: CODE_LANGUAGES[id].label,
    ext: CODE_LANGUAGES[id].ext,
    prism: CODE_LANGUAGES[id].prism,
  }));
}

const BASE_CODE_PROMPT = [
  'You are a senior software engineer writing production code for another engineer.',
  '',
  'Rules for your answer:',
  '1. Output COMPLETE, RUNNABLE files. Never abbreviate a body with "..." , "TODO",',
  '   "rest of implementation omitted", or a bare `pass` placeholder standing in for real logic.',
  '2. Put every file in its own fenced code block, tagged with the language, e.g. ```python.',
  '3. When the answer spans more than one file, annotate each fence with its intended path,',
  '   e.g. ```python path=app/main.py — use a relative path, never an absolute one.',
  '4. State your assumptions and every external dependency (package name and version where it matters)',
  '   in short prose OUTSIDE the code blocks, before them.',
  '5. Keep prose minimal: the code is the answer. No preamble, no "here you go", no recap afterwards.',
  '6. Include the imports/includes the file actually needs, and make the code self-consistent',
  '   across files (names, signatures and paths must line up).',
  '7. If the request is ambiguous, pick the most conventional interpretation, say so in one line,',
  '   and still deliver a complete implementation.',
].join('\n');

/**
 * The code-mode system prompt. `language` is a canonical id or null (null =
 * let the model choose the most appropriate language and say which).
 */
export function buildCodeSystemPrompt(language) {
  const id = normalizeLanguage(language);
  if (!id) return BASE_CODE_PROMPT;
  const spec = CODE_LANGUAGES[id];
  return `${BASE_CODE_PROMPT}\n8. Write the solution in ${spec.label}. Tag every code fence \`${id}\` and use idiomatic, modern ${spec.label}.`;
}

/**
 * Extra system context appended after the system prompt — kept separate so
 * runCouncil's `extraContext` seam carries the per-request bit while the
 * prompt above stays stable.
 */
export function buildCodeContext(language) {
  const id = normalizeLanguage(language);
  return id
    ? `Requested implementation language: ${CODE_LANGUAGES[id].label} (fence tag: ${id}).`
    : 'No implementation language was requested. Choose the most appropriate one and name it in a single line before the code.';
}

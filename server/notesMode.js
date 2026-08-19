// Notes mode: the study-notes directive, the output-format allowlist, and the
// small facts the rest of the app needs about each format (file extension,
// MIME type, label for the picker).
//
// PROVENANCE — this is a carry-over of yanakan19/YanaNotesGenerator, a Claude
// Code slash command that turns a folder of lecture PDFs into compiled LaTeX
// study notes. What survives the port is that project's DOCUMENT CONTRACT and
// its writing rules: a fixed section order (content in delivery order, then a
// Key Summary, then Worked Examples Q&A, then Revision Questions and Answers),
// a variable list after every first-use equation in `Term: FullName (UNITS)`
// form, worked examples written as `Step N:` prose followed by the maths, and
// the "no dashes or hyphens in prose" rule that exists so the notes paste
// cleanly into an open-book exam answer.
//
// SCOPE BOUNDARY — what does NOT survive the port is the half of that project
// that is a local filesystem pipeline: page rendering with pdftoppm, page-by-
// page vision extraction with a checkpoint cache, figure cropping, running
// pdflatex, and the git commit/push step. This app has no filesystem to write
// to, no LaTeX toolchain, and its own upload/vision path already turns a PDF
// into text. So notes mode COMPOSES the document; it never compiles one. See
// the README "Notes mode" section for the honest version of that boundary.

/**
 * Output-format allowlist. Keys are the canonical ids used everywhere else
 * (API, scoring, frontend). Anything not here is a 4xx, never a silent
 * fallback — the same rule code mode applies to `language`.
 */
export const NOTES_FORMATS = {
  markdown: {
    label: 'Markdown',
    ext: 'md',
    mime: 'text/markdown',
    aliases: ['md', 'gfm'],
    // What the model is told to emit. Markdown is the "master markdown" of the
    // source project: the recall document everything else is derived from.
    directive:
      'Write the notes as GitHub-flavoured Markdown. Use `#`/`##`/`###` headings for the ' +
      'section hierarchy, `$…$` and `$$…$$` for maths, and Markdown tables for tabular data.',
  },
  latex: {
    label: 'LaTeX (uninotes)',
    ext: 'tex',
    mime: 'application/x-tex',
    aliases: ['tex', 'uninotes'],
    directive:
      'Write the notes as a LaTeX document body for the `uninotes` style shipped with this app. ' +
      'Use \\section/\\subsection, the `defbox`, `keybox`, `warningbox`, `examplebox` and ' +
      '`revisionbox` environments (their title is ALWAYS a braced argument, e.g. ' +
      '\\begin{keybox}{Key Result: bandwidth}), the `varlist` environment with ' +
      '\\vitem{symbol}{full name}{units} (or \\vitemnd{symbol}{full name} when dimensionless), ' +
      'and \\question{…} / \\wstep{N}{…} / \\result{…} inside worked examples. ' +
      'Do not emit a preamble, \\documentclass or \\begin{document}: the app wraps your body ' +
      'in the shared template.',
  },
};

/** Canonical ids, sorted — the allowlist as the API and UI see it. */
export const NOTES_FORMAT_IDS = Object.keys(NOTES_FORMATS).sort();

/** The format used when notes mode is requested without naming one. */
export const DEFAULT_NOTES_FORMAT = 'markdown';

const ALIAS_TO_ID = (() => {
  const map = new Map();
  for (const [id, spec] of Object.entries(NOTES_FORMATS)) {
    map.set(id, id);
    for (const alias of spec.aliases) map.set(alias, id);
  }
  return map;
})();

/** Resolve a user-supplied format string to a canonical id, or null. */
export function normalizeNotesFormat(input) {
  if (typeof input !== 'string') return null;
  const key = input.trim().toLowerCase();
  if (!key) return null;
  return ALIAS_TO_ID.get(key) ?? null;
}

/** File extension for a canonical id (falls back to .txt). */
export function notesExtensionFor(formatId) {
  return NOTES_FORMATS[formatId]?.ext ?? 'txt';
}

/** Format metadata for the frontend picker. */
export function notesFormatCatalog() {
  return NOTES_FORMAT_IDS.map((id) => ({
    id,
    label: NOTES_FORMATS[id].label,
    ext: NOTES_FORMATS[id].ext,
    mime: NOTES_FORMATS[id].mime,
  }));
}

/**
 * The fixed section order every generated document ends with, carried over
 * verbatim from the source project's formatting contract. Exported because the
 * scoring criteria check for exactly these, and the frontend labels them.
 */
export const NOTES_SECTIONS = Object.freeze([
  { key: 'summary', heading: 'Key Summary' },
  { key: 'worked', heading: 'Worked Examples Q&A' },
  { key: 'revision', heading: 'Revision Questions and Answers' },
]);

const BASE_NOTES_PROMPT = [
  'You are an expert subject tutor and technical note writer. You turn source material into',
  'compact, complete, uniformly formatted study notes that someone revises from and takes into',
  'an open-book exam.',
  '',
  'NON-NEGOTIABLE RULES:',
  '1. FAITHFUL. Every technical fact must come from the source material provided in this',
  '   conversation (attached documents, workspace files, fetched pages, or the question itself).',
  '   Never invent a formula, figure, citation or worked answer that is not supported by it.',
  '   If the sources do not cover something the notes clearly need, write one line saying so',
  '   under a "Gaps in the source material" heading rather than filling the hole from memory.',
  '2. COMPLETE BUT COMPACT. No filler, no repetition, no preamble like "here are your notes",',
  '   but do not summarise technical content away: every definition, equation, result and',
  '   worked step present in the sources must survive into the notes. Title and transition',
  '   material gets one line.',
  '3. FIXED STRUCTURE, in this order: a title line, the content in the order the sources',
  '   present it (numbered sections per topic, subsections per concept), then a section titled',
  '   "Key Summary", then a section titled "Worked Examples Q&A", then a section titled',
  '   "Revision Questions and Answers". Never reorder or drop those three closing sections;',
  '   if the sources contain no worked examples or revision questions, write the heading and',
  '   one line saying the sources contained none.',
  '4. EVERY EQUATION is displayed on its own line and, on first use, followed immediately by a',
  '   variable list naming each symbol in the fixed form "Term: FullName (UNITS)", one per line.',
  '5. WORKED EXAMPLES AND REVISION ANSWERS ARE Q&A. State the problem exactly as given, then',
  '   "Step 1:", "Step 2:" … each a plain-English sentence about what is being done and why,',
  '   with the maths after it, ending in a result line giving the value and its physical',
  '   meaning. Mirror the solution method in the sources so the steps can be followed directly.',
  '6. NO DASHES OR HYPHENS IN PROSE. No em dashes, en dashes, or hyphens used as punctuation or',
  '   to join words in sentence text, so the notes paste cleanly into a handwritten answer.',
  '   Reword with commas, colons, parentheses or a new sentence. Hyphens are allowed ONLY',
  '   inside maths (as minus signs), code, file names and LaTeX command names.',
  '7. Output the notes document and nothing else. No commentary before or after it.',
].join('\n');

/**
 * The notes-mode system prompt. `format` is a canonical id or null (null =
 * the default format).
 */
export function buildNotesSystemPrompt(format = DEFAULT_NOTES_FORMAT) {
  const id = normalizeNotesFormat(format) ?? DEFAULT_NOTES_FORMAT;
  return `${BASE_NOTES_PROMPT}\n8. ${NOTES_FORMATS[id].directive}`;
}

/**
 * Extra system context appended after the system prompt — the per-request bit,
 * kept separate so the prompt above stays stable. `subject` is the optional
 * free-text module/topic label the user supplied; it becomes the document
 * header, exactly as `module.md` did in the source project.
 */
export function buildNotesContext(format = DEFAULT_NOTES_FORMAT, subject = null) {
  const id = normalizeNotesFormat(format) ?? DEFAULT_NOTES_FORMAT;
  const lines = [
    `Requested notes format: ${NOTES_FORMATS[id].label} (${id}).`,
    'The source material for these notes is whatever else appears in these system messages ' +
      '(attached documents, workspace files, fetched web pages). If none of it is present, ' +
      'the question itself is the source, and you must say so in one line at the top.',
  ];
  if (subject) {
    lines.push(`Subject/module label for the document header: ${subject}`);
  }
  return lines.join('\n');
}

// Turns the winning council answer into the structured notes document the
// `result` event carries: a title, the section inventory, the markdown and
// LaTeX renderings, the downloadable files, and the prose-dash lint result.
//
// Pure and DOM-free so it is unit-testable in Node, and so the same parse
// backs both the SSE payload and the tests. Mirrors server/codeBlocks.js in
// role: code mode parses fences out of the winner, notes mode parses a
// document out of it.
//
// The LaTeX side is a TRANSFORM, not a compiler. It emits .tex source that
// loads the vendored `uninotes` style (served at /notes/uninotes.sty); nothing
// in this app runs pdflatex. See the README "Notes mode" section.

import { NOTES_FORMATS, NOTES_SECTIONS, DEFAULT_NOTES_FORMAT, normalizeNotesFormat } from './notesMode.js';

/**
 * Models often wrap a whole document in one fence ("```markdown … ```"), which
 * is packaging rather than content. Unwrap exactly that case: a single fence
 * spanning the entire answer.
 */
export function unwrapDocumentFence(content) {
  const text = (content ?? '').trim();
  const m = /^```([A-Za-z0-9_+-]*)\n([\s\S]*?)\n?```$/.exec(text);
  if (!m) return text;
  // Only unwrap when there is no second fence inside — otherwise the answer is
  // prose containing code blocks and the first fence is real content.
  if (m[2].includes('```')) return text;
  return m[2].trim();
}

/** Heading inventory: `#`-style for markdown, \section-style for LaTeX. */
export function extractHeadings(body, format) {
  const headings = [];
  if (format === 'latex') {
    const re = /\\(section|subsection|subsubsection)\*?\{([^}]*)\}/g;
    let m;
    while ((m = re.exec(body))) {
      headings.push({ level: { section: 1, subsection: 2, subsubsection: 3 }[m[1]], text: m[2].trim() });
    }
    return headings;
  }
  for (const line of body.split('\n')) {
    const m = /^(#{1,6})\s+(.*\S)\s*$/.exec(line);
    if (m) headings.push({ level: m[1].length, text: m[2].trim() });
  }
  return headings;
}

/** Case- and punctuation-insensitive heading match. */
function headingKey(text) {
  return text.toLowerCase().replace(/&amp;/g, '&').replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Which of the three mandatory closing sections the document actually has.
 * The source project's formatting contract requires all three, always.
 */
export function sectionInventory(headings) {
  const keys = headings.map((h) => headingKey(h.text));
  return NOTES_SECTIONS.map(({ key, heading }) => {
    const want = headingKey(heading);
    return {
      key,
      heading,
      present: keys.some((k) => k === want || k.includes(want)),
    };
  });
}

/**
 * The source project's A7 prose lint: dashes used as punctuation or to join
 * words in sentence text. Maths (minus signs), code fences, LaTeX command
 * names, file names and URLs are exempt, so this reports what a human would
 * actually have to reword.
 *
 * Returns the offending lines, capped, plus the total count. Reported, never
 * rewritten: silently editing the winning answer would make the notes disagree
 * with the answer the council actually produced.
 */
export function lintProseDashes(body, { maxHits = 20 } = {}) {
  const hits = [];
  let inFence = false;
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    // Strip the exempt spans before looking.
    const stripped = line
      .replace(/\$\$[\s\S]*?\$\$/g, ' ')
      .replace(/\$[^$\n]*\$/g, ' ')
      .replace(/\\\[[\s\S]*?\\\]/g, ' ')
      .replace(/\\\([\s\S]*?\\\)/g, ' ')
      .replace(/`[^`\n]*`/g, ' ')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/\\[A-Za-z]+/g, ' ')
      .replace(/\S+\.(?:md|tex|pdf|png|jpg|py|js|sty)\b/gi, ' ');
    if (/[–—]/.test(stripped) || /\s-\s/.test(stripped) || /[A-Za-z]-[A-Za-z]/.test(stripped)) {
      if (hits.length < maxHits) hits.push({ line: i + 1, text: line.trim().slice(0, 200) });
    }
  }
  return { count: hits.length, hits, clean: hits.length === 0 };
}

/** Title: the first level-1 heading, else the first non-empty line, else null. */
function deriveTitle(body, headings, subject) {
  const h1 = headings.find((h) => h.level === 1);
  if (h1) return h1.text;
  const first = body.split('\n').map((l) => l.trim()).find(Boolean);
  if (first && first.length <= 120) return first.replace(/^#+\s*/, '');
  return subject || 'Study notes';
}

const TEX_ESCAPES = { '&': '\\&', '%': '\\%', '$': '\\$', '#': '\\#', '_': '\\_', '{': '\\{', '}': '\\}' };

function escapeTex(text) {
  return text.replace(/[&%$#_{}]/g, (c) => TEX_ESCAPES[c]).replace(/\\?~/g, '\\textasciitilde{}');
}

/** Inline markdown (bold/italic/code) to LaTeX, leaving maths spans alone. */
function inlineToTex(text) {
  const parts = [];
  const re = /(\$\$[\s\S]*?\$\$|\$[^$\n]*\$|`[^`\n]*`)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    parts.push({ lit: false, value: text.slice(last, m.index) });
    parts.push({ lit: true, value: m[0] });
    last = m.index + m[0].length;
  }
  parts.push({ lit: false, value: text.slice(last) });

  return parts
    .map((p) => {
      if (!p.lit) {
        return escapeTex(p.value)
          .replace(/\*\*([^*]+)\*\*/g, '\\textbf{$1}')
          .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1\\emph{$2}');
      }
      if (p.value.startsWith('```')) return p.value;
      if (p.value.startsWith('`')) return `\\texttt{${escapeTex(p.value.slice(1, -1))}}`;
      if (p.value.startsWith('$$')) return `\\[${p.value.slice(2, -2)}\\]`;
      return `\\(${p.value.slice(1, -1)}\\)`;
    })
    .join('');
}

/**
 * Markdown notes body to a LaTeX body for the `uninotes` style.
 *
 * Deliberately modest: headings, lists, display maths, fenced code and inline
 * emphasis. It does not try to reconstruct the source project's tcolorbox
 * environments from prose — asking the model for LaTeX directly (format:
 * "latex") is the way to get those, and it says so in the prompt.
 */
export function markdownToTex(markdown) {
  const out = [];
  const lines = markdown.split('\n');
  let listDepth = 0;
  let inFence = false;
  let fenceLines = [];
  let skippedTitle = false;

  const closeList = () => {
    while (listDepth > 0) { out.push('\\end{itemize}'); listDepth -= 1; }
  };

  for (const raw of lines) {
    if (/^\s*```/.test(raw)) {
      if (inFence) {
        out.push('\\begin{verbatim}', ...fenceLines, '\\end{verbatim}');
        fenceLines = [];
        inFence = false;
      } else {
        closeList();
        inFence = true;
      }
      continue;
    }
    if (inFence) { fenceLines.push(raw); continue; }

    const heading = /^(#{1,6})\s+(.*\S)\s*$/.exec(raw);
    if (heading) {
      closeList();
      const level = heading[1].length;
      const text = inlineToTex(heading[2].replace(/^\d+(\.\d+)*[.)]?\s*/, ''));
      // The first H1 is the document title; \notestitle already prints it.
      if (level === 1 && !skippedTitle) { skippedTitle = true; continue; }
      const cmd = level <= 2 ? 'section' : level === 3 ? 'subsection' : 'subsubsection';
      out.push(`\\${cmd}{${text}}`);
      continue;
    }

    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(raw);
    if (bullet) {
      if (listDepth === 0) { out.push('\\begin{itemize}'); listDepth = 1; }
      out.push(`  \\item ${inlineToTex(bullet[2])}`);
      continue;
    }

    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(raw);
    if (numbered) {
      if (listDepth === 0) { out.push('\\begin{itemize}'); listDepth = 1; }
      out.push(`  \\item ${inlineToTex(numbered[1])}`);
      continue;
    }

    if (!raw.trim()) { closeList(); out.push(''); continue; }
    closeList();
    out.push(inlineToTex(raw));
  }
  if (inFence && fenceLines.length) out.push('\\begin{verbatim}', ...fenceLines, '\\end{verbatim}');
  closeList();

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** URL the vendored style is served from (see public/notes/uninotes.sty). */
export const UNINOTES_STYLE_URL = '/notes/uninotes.sty';

/**
 * Wraps a LaTeX body in the source project's week template: the shared style,
 * the module header, the title block and a one-page contents.
 */
export function texDocument(body, { title = 'Study notes', subject = null } = {}) {
  const label = subject || title;
  return [
    '% Generated by YanaLLM notes mode. Formatting derives from',
    '% yanakan19/YanaNotesGenerator (templates/week_template.tex + uninotes.sty).',
    '% Compile: put uninotes.sty (downloadable at /notes/uninotes.sty) next to this',
    '% file and run `pdflatex -interaction=nonstopmode <file>.tex` TWICE.',
    '\\documentclass[10pt,a4paper]{article}',
    '\\usepackage{uninotes}',
    '',
    `\\notesmodule{${escapeTex(label)}}{${escapeTex(title)}}{}{}`,
    '',
    '\\begin{document}',
    '',
    '\\notestitle',
    '',
    '\\tableofcontents',
    '\\newpage',
    '',
    body,
    '',
    '\\end{document}',
    '',
  ].join('\n');
}

function safeFileStem(title) {
  const stem = (title || 'notes')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return stem || 'notes';
}

/**
 * Parse a winning answer into the `result.notes` payload.
 *
 * @param {string} content winning answer
 * @param {{format?: string, subject?: string|null}} options
 */
export function buildNotesDocument(content, { format = DEFAULT_NOTES_FORMAT, subject = null } = {}) {
  const formatId = normalizeNotesFormat(format) ?? DEFAULT_NOTES_FORMAT;
  const body = unwrapDocumentFence(content);
  const headings = extractHeadings(body, formatId);
  const sections = sectionInventory(headings);
  const title = deriveTitle(body, headings, subject);
  const lint = lintProseDashes(body);

  const markdown = formatId === 'markdown' ? body : null;
  const texBody = formatId === 'latex' ? body : markdownToTex(body);
  const tex = texDocument(texBody, { title, subject });

  const stem = safeFileStem(subject ? `${subject}_${title}` : title);
  const files = [
    ...(markdown ? [{ name: `${stem}.md`, mime: NOTES_FORMATS.markdown.mime, content: markdown }] : []),
    { name: `${stem}.tex`, mime: NOTES_FORMATS.latex.mime, content: tex },
  ];

  return {
    mode: 'notes',
    format: formatId,
    ...(subject ? { subject } : {}),
    title,
    body,
    headings,
    sections,
    lint,
    files,
    styleUrl: UNINOTES_STYLE_URL,
    // Restated on the wire so no client ever assumes otherwise: this app
    // composes notes, it does not compile them.
    compiled: false,
  };
}

// LaTeX helpers for the client: find math in a model's answer, and turn an
// answer into .tex source.
//
// A separate ES module rather than inline in app.js so the parsing rules can
// be unit-tested in Node without a DOM (see tests/latex.test.js). Nothing
// here touches `document` or `window`.

// Math delimiters, longest-first so `\[` isn't mistaken for an escaped `[`
// and `$$` isn't read as two empty inline spans.
export const MATH_DELIMITERS = Object.freeze([
  { open: '$$', close: '$$', display: true },
  { open: '\\[', close: '\\]', display: true },
  { open: '\\(', close: '\\)', display: false },
  { open: '$', close: '$', display: false },
]);

/**
 * Splits an answer into `text`, `code` and `math` segments.
 *
 * Fenced code blocks are handed back whole and never scanned for math: a
 * shell snippet full of `$VAR` is not an equation, and rendering it as one
 * is worse than not rendering at all. Single-`$` spans are also rejected
 * when the body starts/ends with whitespace or spans a line, which is what
 * prose about money ("$5 and $10 each") looks like.
 *
 * @param {string} text
 * @returns {Array<{type:'text'|'code', value:string} | {type:'math', value:string, display:boolean}>}
 */
export function splitMath(text) {
  const segments = [];
  let literal = '';
  let i = 0;

  const flush = () => {
    if (literal) segments.push({ type: 'text', value: literal });
    literal = '';
  };

  while (i < text.length) {
    if (text.startsWith('```', i)) {
      const end = text.indexOf('```', i + 3);
      const stop = end === -1 ? text.length : end + 3;
      flush();
      segments.push({ type: 'code', value: text.slice(i, stop) });
      i = stop;
      continue;
    }
    // A backslash-escaped dollar is a literal dollar, not a delimiter.
    if (text[i] === '\\' && text[i + 1] === '$') {
      literal += '$';
      i += 2;
      continue;
    }

    const delim = MATH_DELIMITERS.find((d) => text.startsWith(d.open, i));
    if (delim) {
      const end = text.indexOf(delim.close, i + delim.open.length);
      const body = end === -1 ? null : text.slice(i + delim.open.length, end);
      const plausible =
        body !== null && body.trim() !== '' && !(delim.open === '$' && /^\s|\s$|\n/.test(body));
      if (plausible) {
        flush();
        segments.push({ type: 'math', value: body, display: delim.display });
        i = end + delim.close.length;
        continue;
      }
    }

    literal += text[i];
    i += 1;
  }

  flush();
  return segments;
}

/** Strips the ``` fence off a code segment, leaving the body. */
export function codeBody(fenced) {
  return fenced.replace(/^```[^\n]*\n?/, '').replace(/```$/, '');
}

/** True when an answer is a LaTeX document, or contains real LaTeX math. */
export function looksLikeLatex(text) {
  if (/\\documentclass/.test(text)) return true;
  if (/\\begin\{(equation|align|gather|matrix|pmatrix|bmatrix|cases|array|tabular)\*?\}/.test(text)) return true;
  return splitMath(text).some((s) => s.type === 'math');
}

export const TEX_PREAMBLE = `\\documentclass[11pt]{article}
\\usepackage[utf8]{inputenc}
\\usepackage{amsmath,amssymb}
\\begin{document}

`;

/**
 * Turns an answer into compilable .tex source.
 *
 * An answer that already is a document (it has a \documentclass) is handed
 * through untouched — rewriting someone's preamble would only break it.
 * Anything else is wrapped in a minimal article, with math delimiters
 * normalised to \( \) and \[ \] because `$…$` is discouraged in modern LaTeX
 * and `$$…$$` is outright broken with amsmath.
 */
export function toTexDocument(text) {
  if (/\\documentclass/.test(text)) return text;
  const body = splitMath(text)
    .map((seg) => {
      if (seg.type === 'math') return seg.display ? `\\[\n${seg.value}\n\\]` : `\\(${seg.value}\\)`;
      if (seg.type === 'code') return `\\begin{verbatim}\n${codeBody(seg.value)}\n\\end{verbatim}`;
      return seg.value;
    })
    .join('');
  return `${TEX_PREAMBLE}${body}\n\n\\end{document}\n`;
}

// public/latex.js is deliberately DOM-free so its parsing rules can be
// tested here rather than only in a browser.
import { describe, it, expect } from 'vitest';
import { splitMath, looksLikeLatex, toTexDocument, codeBody } from '../public/latex.js';

const kinds = (text) => splitMath(text).map((s) => s.type);
const maths = (text) => splitMath(text).filter((s) => s.type === 'math');

describe('splitMath', () => {
  it('leaves plain prose as a single text segment', () => {
    expect(splitMath('Just an ordinary answer.')).toEqual([{ type: 'text', value: 'Just an ordinary answer.' }]);
  });

  it('finds inline math in $…$', () => {
    expect(maths('Euler wrote $e^{i\\pi}+1=0$ here.')).toEqual([
      { type: 'math', value: 'e^{i\\pi}+1=0', display: false },
    ]);
  });

  it('finds display math in $$…$$ and marks it as display', () => {
    const [math] = maths('Result:\n$$\\int_0^1 x\\,dx = \\frac12$$\n');
    expect(math.display).toBe(true);
    expect(math.value).toBe('\\int_0^1 x\\,dx = \\frac12');
  });

  it('supports the \\( \\) and \\[ \\] delimiters', () => {
    expect(maths('a \\(x^2\\) b')).toEqual([{ type: 'math', value: 'x^2', display: false }]);
    expect(maths('a \\[x^2\\] b')).toEqual([{ type: 'math', value: 'x^2', display: true }]);
  });

  it('prefers $$ over $ so display math is not read as two empty spans', () => {
    expect(maths('$$a+b$$')).toEqual([{ type: 'math', value: 'a+b', display: true }]);
  });

  it('never looks for math inside a fenced code block', () => {
    const text = 'Run this:\n```bash\necho $HOME and $PATH\n```\nDone.';
    expect(kinds(text)).toEqual(['text', 'code', 'text']);
    expect(maths(text)).toEqual([]);
  });

  it('treats an unterminated code fence as code to the end', () => {
    expect(kinds('intro\n```js\nconst x = 1;')).toEqual(['text', 'code']);
  });

  it('leaves prose about money alone', () => {
    // "$5 and $10" would otherwise become the "math" `5 and `.
    expect(maths('It costs $5 and $10 respectively.')).toEqual([]);
    expect(maths('Between $ 20 $ and nothing.')).toEqual([]);
  });

  it('treats an escaped dollar as a literal dollar', () => {
    const segments = splitMath('Costs \\$40 flat.');
    expect(segments).toEqual([{ type: 'text', value: 'Costs $40 flat.' }]);
  });

  it('leaves an unclosed delimiter as text', () => {
    expect(kinds('An unmatched $x + y with no end')).toEqual(['text']);
  });

  it('ignores empty math', () => {
    expect(maths('nothing $$ $$ here')).toEqual([]);
  });

  it('handles several math spans in one answer', () => {
    const found = maths('First $a$, then $$b$$, then \\(c\\).');
    expect(found.map((m) => m.value)).toEqual(['a', 'b', 'c']);
    expect(found.map((m) => m.display)).toEqual([false, true, false]);
  });

  it('round-trips: concatenating the segments loses nothing but delimiters', () => {
    const text = 'Given $a^2$ and code:\n```\nx\n```\nend.';
    const rebuilt = splitMath(text)
      .map((s) => (s.type === 'math' ? `$${s.value}$` : s.value))
      .join('');
    expect(rebuilt).toBe(text);
  });
});

describe('codeBody', () => {
  it('strips the fence and its language tag', () => {
    expect(codeBody('```js\nconst x = 1;\n```')).toBe('const x = 1;\n');
    expect(codeBody('```\nplain\n```')).toBe('plain\n');
  });
});

describe('looksLikeLatex', () => {
  it('recognises a full document', () => {
    expect(looksLikeLatex('\\documentclass{article}\n\\begin{document}\nhi\n\\end{document}')).toBe(true);
  });

  it('recognises a maths environment', () => {
    expect(looksLikeLatex('\\begin{align}\na &= b\n\\end{align}')).toBe(true);
    expect(looksLikeLatex('\\begin{equation*}\nE=mc^2\n\\end{equation*}')).toBe(true);
  });

  it('recognises inline and display math', () => {
    expect(looksLikeLatex('The value $x^2$ grows.')).toBe(true);
    expect(looksLikeLatex('$$\\sum_{i=1}^n i$$')).toBe(true);
  });

  it('says no to an ordinary prose answer', () => {
    expect(looksLikeLatex('There are three reasons for this, and the first is cost.')).toBe(false);
  });

  it('says no to code that merely uses dollar signs', () => {
    expect(looksLikeLatex('```sh\necho $PATH\n```')).toBe(false);
  });
});

describe('toTexDocument', () => {
  it('passes a complete document through untouched', () => {
    const doc = '\\documentclass{book}\n\\begin{document}\nBody.\n\\end{document}\n';
    expect(toTexDocument(doc)).toBe(doc);
  });

  it('wraps a bare answer in a compilable article', () => {
    const tex = toTexDocument('Hello there.');
    expect(tex).toContain('\\documentclass[11pt]{article}');
    expect(tex).toContain('\\usepackage{amsmath,amssymb}');
    expect(tex).toContain('\\begin{document}');
    expect(tex.trimEnd().endsWith('\\end{document}')).toBe(true);
    expect(tex).toContain('Hello there.');
  });

  it('normalises math delimiters to \\( \\) and \\[ \\]', () => {
    const tex = toTexDocument('Inline $a^2$ and display $$b^2$$.');
    expect(tex).toContain('\\(a^2\\)');
    expect(tex).toContain('\\[\nb^2\n\\]');
    expect(tex).not.toContain('$$');
  });

  it('turns fenced code into a verbatim block', () => {
    const tex = toTexDocument('See:\n```js\nconst x = 1;\n```\n');
    expect(tex).toContain('\\begin{verbatim}');
    expect(tex).toContain('const x = 1;');
    expect(tex).toContain('\\end{verbatim}');
  });
});

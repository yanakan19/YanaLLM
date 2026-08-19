import { describe, it, expect } from 'vitest';
import {
  unwrapDocumentFence,
  extractHeadings,
  sectionInventory,
  lintProseDashes,
  markdownToTex,
  texDocument,
  buildNotesDocument,
  UNINOTES_STYLE_URL,
} from '../server/notesDoc.js';

const NOTES_MD = [
  '# ES386 Week 6 Notes: Modal Analysis',
  '',
  '## 1. Equation of motion',
  '',
  'A lumped undamped system with n degrees of freedom obeys',
  '',
  '$$M\\ddot{x} + Kx = 0$$',
  '',
  'M: mass matrix (kg)',
  'K: stiffness matrix (N/m)',
  '',
  '- Number of modes equals the number of degrees of freedom.',
  '- Higher modes carry more nodes.',
  '',
  '## Key Summary',
  '',
  'The eigenvalue problem sets the natural frequencies.',
  '',
  '## Worked Examples Q&A',
  '',
  '### Worked Example 1: 2 DoF mode shapes',
  'Question. Verify the natural frequencies of the given system.',
  '',
  'Step 1: form the matrix A from M and K.',
  'Step 2: solve for the eigenvectors.',
  'Result. Both frequencies are verified, 1.41 and 2 rad/s.',
  '',
  '## Revision Questions and Answers',
  '',
  'Question 1. What is a normal mode?',
  'A natural frequency together with its mode shape.',
].join('\n');

describe('unwrapDocumentFence', () => {
  it('unwraps a whole-answer fence', () => {
    expect(unwrapDocumentFence('```markdown\n# Notes\n\nbody\n```')).toBe('# Notes\n\nbody');
  });

  it('leaves prose containing code blocks alone', () => {
    const answer = 'intro\n\n```py\nx = 1\n```\n\nmore';
    expect(unwrapDocumentFence(answer)).toBe(answer);
  });

  it('leaves an unfenced document alone and trims', () => {
    expect(unwrapDocumentFence('  # Notes\n')).toBe('# Notes');
  });
});

describe('headings and section inventory', () => {
  it('reads markdown headings with their levels', () => {
    const headings = extractHeadings(NOTES_MD, 'markdown');
    expect(headings[0]).toEqual({ level: 1, text: 'ES386 Week 6 Notes: Modal Analysis' });
    expect(headings.some((h) => h.level === 3)).toBe(true);
  });

  it('reads latex sectioning commands', () => {
    const headings = extractHeadings('\\section{Topic}\n\\subsection{Detail}', 'latex');
    expect(headings).toEqual([
      { level: 1, text: 'Topic' },
      { level: 2, text: 'Detail' },
    ]);
  });

  it('finds all three mandatory closing sections', () => {
    const inv = sectionInventory(extractHeadings(NOTES_MD, 'markdown'));
    expect(inv.map((s) => s.key)).toEqual(['summary', 'worked', 'revision']);
    expect(inv.every((s) => s.present)).toBe(true);
  });

  it('reports a missing section rather than inventing it', () => {
    const inv = sectionInventory([{ level: 1, text: 'Key Summary' }]);
    expect(inv.find((s) => s.key === 'summary').present).toBe(true);
    expect(inv.find((s) => s.key === 'revision').present).toBe(false);
  });
});

describe('prose dash lint (the source project A7 rule)', () => {
  it('passes clean prose', () => {
    expect(lintProseDashes(NOTES_MD).clean).toBe(true);
  });

  it('flags em dashes, spaced hyphens and joined compounds', () => {
    const out = lintProseDashes('The sensor — a thermocouple — drifts.\ncold-junction compensation matters.');
    expect(out.count).toBe(2);
    expect(out.clean).toBe(false);
  });

  it('exempts maths, code, LaTeX commands, URLs and file names', () => {
    const body = [
      'The result is $a - b$ exactly.',
      'Run `npm run build` now.',
      '\\vitem{x}{displacement}{m}',
      'See https://example.com/a-b for detail.',
      'Saved to week-06.tex today.',
    ].join('\n');
    expect(lintProseDashes(body).count).toBe(0);
  });
});

describe('markdownToTex', () => {
  const tex = markdownToTex(NOTES_MD);

  it('drops the title H1 (the template prints it) and maps the hierarchy', () => {
    expect(tex).not.toContain('ES386 Week 6 Notes');
    expect(tex).toContain('\\section{Equation of motion}');
    expect(tex).toContain('\\subsection{Worked Example 1: 2 DoF mode shapes}');
  });

  it('turns display maths into \\[ \\] and lists into itemize', () => {
    expect(tex).toContain('\\[M\\ddot{x} + Kx = 0\\]');
    expect(tex).toContain('\\begin{itemize}');
    expect(tex).toContain('\\item Number of modes');
    expect(tex).toContain('\\end{itemize}');
  });

  it('escapes LaTeX specials in prose but not inside maths', () => {
    const out = markdownToTex('Costs 50% of $E = mc^2$ and uses A & B.');
    expect(out).toContain('50\\%');
    expect(out).toContain('A \\& B');
    expect(out).toContain('\\(E = mc^2\\)');
  });

  it('keeps fenced code as verbatim', () => {
    const out = markdownToTex('intro\n\n```\nx = 1\n```\n');
    expect(out).toContain('\\begin{verbatim}');
    expect(out).toContain('x = 1');
  });
});

describe('texDocument', () => {
  it('loads the shared style and never nests a second preamble', () => {
    const doc = texDocument('\\section{A}', { title: 'Modal Analysis', subject: 'ES386' });
    expect(doc).toContain('\\usepackage{uninotes}');
    expect(doc).toContain('\\notesmodule{ES386}{Modal Analysis}');
    expect(doc).toContain('\\tableofcontents');
    expect(doc.match(/\\documentclass/g)).toHaveLength(1);
    expect(doc.trimEnd().endsWith('\\end{document}')).toBe(true);
  });
});

describe('buildNotesDocument', () => {
  it('produces both files for a markdown run', () => {
    const doc = buildNotesDocument(NOTES_MD, { format: 'markdown', subject: 'ES386' });
    expect(doc.mode).toBe('notes');
    expect(doc.format).toBe('markdown');
    expect(doc.compiled).toBe(false);
    expect(doc.styleUrl).toBe(UNINOTES_STYLE_URL);
    expect(doc.title).toBe('ES386 Week 6 Notes: Modal Analysis');
    expect(doc.sections.every((s) => s.present)).toBe(true);
    expect(doc.lint.clean).toBe(true);
    expect(doc.files.map((f) => f.name.split('.').pop())).toEqual(['md', 'tex']);
    expect(doc.files[0].content).toBe(NOTES_MD);
    expect(doc.files[1].content).toContain('\\usepackage{uninotes}');
  });

  it('a latex run ships only the .tex, wrapped in the template', () => {
    const doc = buildNotesDocument('\\section{Modes}\n\\begin{keybox}{Key Result: modes}\ntext\n\\end{keybox}', {
      format: 'latex',
    });
    expect(doc.files).toHaveLength(1);
    expect(doc.files[0].name.endsWith('.tex')).toBe(true);
    expect(doc.files[0].content).toContain('\\begin{keybox}{Key Result: modes}');
    expect(doc.files[0].content.match(/\\begin\{document\}/g)).toHaveLength(1);
  });

  it('unwraps a fenced answer before parsing it', () => {
    const doc = buildNotesDocument('```markdown\n# Title\n\n## Key Summary\n\nx\n```');
    expect(doc.title).toBe('Title');
    expect(doc.body.startsWith('# Title')).toBe(true);
  });

  it('reports missing sections and dash hits rather than silently fixing them', () => {
    const doc = buildNotesDocument('# Sloppy notes\n\nA half-baked answer — with dashes.');
    expect(doc.sections.every((s) => !s.present)).toBe(true);
    expect(doc.lint.clean).toBe(false);
    expect(doc.body).toContain('half-baked');
  });

  it('file names are filesystem-safe', () => {
    const doc = buildNotesDocument('# Week 6: modes / shapes?', { subject: 'ES386 Dynamics' });
    expect(doc.files[0].name).toMatch(/^[A-Za-z0-9_]+\.md$/);
  });
});

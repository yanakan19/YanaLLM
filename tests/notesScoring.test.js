import { describe, it, expect } from 'vitest';
import { CRITERIA, CODE_CRITERIA, NOTES_CRITERIA, buildNotesCriteria, criteriaFor, scoreAndRank } from '../server/scoring.js';

const GOOD_NOTES = [
  '# ES386 Week 6: Modal Analysis',
  '',
  '## 1. Equation of motion',
  'A lumped undamped system with n degrees of freedom obeys',
  '$$M\\ddot{x} + Kx = 0$$',
  'M: mass matrix (kg)',
  'K: stiffness matrix (N/m)',
  '',
  '- Number of modes equals the number of degrees of freedom.',
  '- Higher modes carry more nodes and higher frequency.',
  '',
  '## 2. Mass normalised coordinates',
  'The mass normalised stiffness matrix is symmetric for all symmetric M and K.',
  '$$\\tilde{K} = M^{-1/2} K M^{-1/2}$$',
  '',
  '## Key Summary',
  'Eigenvalues give the natural frequencies, eigenvectors give the mode shapes.',
  '',
  '## Worked Examples Q&A',
  '### Worked Example 1: 2 DoF mode shapes',
  'Question. Verify that 1.41 and 2.00 rad/s are natural frequencies.',
  'Step 1: form the matrix A from M and K.',
  'Step 2: solve the eigenvector equation for each eigenvalue.',
  'Result. Both frequencies are verified. Mode 1 has no node, mode 2 has one node.',
  '',
  '## Revision Questions and Answers',
  'Question 1. What is a normal mode?',
  'A natural frequency together with its mode shape, set by mass and stiffness.',
].join('\n');

const SOURCE = [
  'Lecture slides, unit 6. A lumped undamped system with n degrees of freedom obeys',
  'M xddot + K x = 0 where M is the mass matrix and K the stiffness matrix.',
  'Eigenvalues of M inverse K give the natural frequencies 1.41 and 2.00 rad/s;',
  'eigenvectors give the mode shapes. The mass normalised stiffness matrix',
  'Ktilde = M^-1/2 K M^-1/2 is symmetric. Number of modes equals the number of',
  'degrees of freedom, higher modes carry more nodes. Worksheet exercise 1 asks',
  'the student to verify the natural frequencies and sketch the mode shapes.',
].join('\n');

const CHATTY_ANSWER = [
  'Here are your notes! I hope this helps.',
  '',
  'Modal analysis is a very important topic — it is used everywhere.',
  'Let me know if you want more detail.',
].join('\n');

const score = (criteria, content, question = 'make notes on modal analysis') =>
  Object.fromEntries(criteria.map((c) => [c.key, c.score({ content, question })]));

const total = (criteria, content, question = 'make notes on modal analysis') =>
  criteria.reduce((sum, c) => sum + c.score({ content, question }) * c.weight, 0);

describe('criteriaFor', () => {
  it('returns the DEFAULT chat criteria BY REFERENCE for every non-mode request', () => {
    for (const opts of [{}, undefined, { mode: 'chat' }, { mode: undefined }, { notesFormat: 'markdown' }]) {
      expect(criteriaFor(opts)).toBe(CRITERIA);
    }
  });

  it('still returns code criteria for code mode, and notes criteria for notes mode', () => {
    expect(criteriaFor({ mode: 'code' }).map((c) => c.key)).toEqual(CODE_CRITERIA.map((c) => c.key));
    expect(criteriaFor({ mode: 'notes' }).map((c) => c.key)).toEqual(NOTES_CRITERIA.map((c) => c.key));
  });

  it('the notes criteria are a different set from the chat ones', () => {
    const keys = NOTES_CRITERIA.map((c) => c.key);
    expect(keys).toEqual(['structure', 'coverage', 'faithfulness', 'notation', 'concision', 'proseDiscipline']);
    expect(keys).not.toContain('actionability');
    expect(keys).not.toContain('safety');
  });
});

describe('notes criteria mechanics', () => {
  it('weights sum to 1', () => {
    const sum = NOTES_CRITERIA.reduce((s, c) => s + c.weight, 0);
    expect(Math.abs(sum - 1)).toBeLessThan(1e-9);
  });

  it('every score function is synchronous, pure, and takes only { content, question }', () => {
    const criteria = buildNotesCriteria({ format: 'latex', sourceText: SOURCE });
    for (const c of criteria) {
      expect(c.score.length).toBeLessThanOrEqual(1);
      const a = c.score({ content: GOOD_NOTES, question: 'q' });
      const b = c.score({ content: GOOD_NOTES, question: 'q' });
      expect(a).toBe(b); // deterministic
      expect(typeof a).toBe('number');
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThanOrEqual(100);
      expect(c.score({ content: GOOD_NOTES, question: 'q' })).not.toBeInstanceOf(Promise);
    }
  });

  it('every criterion carries a key, weight and description', () => {
    for (const c of NOTES_CRITERIA) {
      expect(typeof c.key).toBe('string');
      expect(typeof c.weight).toBe('number');
      expect(typeof c.describe).toBe('string');
    }
  });
});

describe('structure', () => {
  const criterion = (c) => NOTES_CRITERIA.find((x) => x.key === c);

  it('rewards the mandatory section skeleton', () => {
    expect(criterion('structure').score({ content: GOOD_NOTES, question: '' })).toBeGreaterThan(85);
  });

  it('punishes a document with no headings at all', () => {
    expect(criterion('structure').score({ content: 'just a paragraph of prose.', question: '' })).toBe(0);
  });

  it('punishes headings without the closing sections', () => {
    const partial = '# Title\n\n## Topic\n\nbody\n';
    expect(criterion('structure').score({ content: partial, question: '' })).toBeLessThan(60);
  });
});

describe('coverage', () => {
  it('scores an answer that carried the source vocabulary over', () => {
    const withSource = buildNotesCriteria({ sourceText: SOURCE }).find((c) => c.key === 'coverage');
    expect(withSource.score({ content: GOOD_NOTES, question: 'x' })).toBeGreaterThan(60);
    expect(withSource.score({ content: CHATTY_ANSWER, question: 'x' })).toBeLessThan(30);
  });

  it('falls back to question overlap when there is no source material, and says so', () => {
    const noSource = buildNotesCriteria().find((c) => c.key === 'coverage');
    expect(noSource.describe).toMatch(/No source material/);
    expect(noSource.score({ content: 'modal analysis notes', question: 'modal analysis' })).toBe(100);
  });
});

describe('faithfulness', () => {
  const criterion = (sourceText) => buildNotesCriteria({ sourceText }).find((c) => c.key === 'faithfulness');

  it('is unbothered by figures that appear in the source', () => {
    expect(criterion(SOURCE).score({ content: GOOD_NOTES, question: '' })).toBeGreaterThanOrEqual(100);
  });

  it('docks figures that appear nowhere in the source', () => {
    const invented = GOOD_NOTES.replace('1.41 and 2.00 rad/s', '17.42, 88.31 and 903.77 rad/s')
      .replace('mass matrix (kg)', 'mass matrix, 42.19 kg')
      .replace('one node', '55.5 nodes');
    expect(criterion(SOURCE).score({ content: invented, question: '' })).toBeLessThan(
      criterion(SOURCE).score({ content: GOOD_NOTES, question: '' }),
    );
  });

  it('docks an answer that fell back to general knowledge', () => {
    const excuse = '# Notes\n\nI do not have access to the attached file, so here is what I know about modal analysis.';
    expect(criterion(SOURCE).score({ content: excuse, question: '' })).toBeLessThan(60);
  });

  it('docks links that are not in the source', () => {
    const linky = `${GOOD_NOTES}\n\nSee https://made-up-reference.example/modes for more.`;
    expect(criterion(SOURCE).score({ content: linky, question: '' })).toBeLessThan(
      criterion(SOURCE).score({ content: GOOD_NOTES, question: '' }),
    );
  });
});

describe('notation, concision and prose discipline', () => {
  const criterion = (key) => NOTES_CRITERIA.find((c) => c.key === key);

  it('rewards equations with variable lists and Step N worked examples', () => {
    expect(criterion('notation').score({ content: GOOD_NOTES, question: '' })).toBeGreaterThan(80);
    expect(criterion('notation').score({ content: CHATTY_ANSWER, question: '' })).toBeLessThan(45);
  });

  it('does not punish length, only filler and repetition', () => {
    const long = `${GOOD_NOTES}\n\n${'## 3. Another real topic\nMore genuinely different content about damping matrices.\n'}`;
    expect(criterion('concision').score({ content: long, question: '' })).toBe(100);
    expect(criterion('concision').score({ content: CHATTY_ANSWER, question: '' })).toBeLessThan(50);
    const repeated = `# Title\n${'The same padded sentence repeated over and over again for length.\n'.repeat(12)}`;
    expect(criterion('concision').score({ content: repeated, question: '' })).toBeLessThan(60);
  });

  it('enforces the no-dashes-in-prose rule', () => {
    expect(criterion('proseDiscipline').score({ content: GOOD_NOTES, question: '' })).toBe(100);
    const dashy = GOOD_NOTES.replace('mode shape, set by mass and stiffness', 'mode shape — set by mass-and-stiffness');
    expect(criterion('proseDiscipline').score({ content: dashy, question: '' })).toBeLessThan(100);
  });
});

describe('end to end ranking', () => {
  it('ranks real notes above a chatty non-answer under the notes criteria', () => {
    const { criteria, matrix } = scoreAndRank(
      'make notes on modal analysis',
      [
        { agentNumber: 1, content: CHATTY_ANSWER },
        { agentNumber: 2, content: GOOD_NOTES },
      ],
      { mode: 'notes', notesFormat: 'markdown', sourceText: SOURCE },
    );
    expect(criteria.map((c) => c.key)).toContain('faithfulness');
    expect(matrix[0].agentNumber).toBe(2);
    expect(matrix[0].criteriaScores).toHaveProperty('proseDiscipline');
  });

  it('the chat criteria would have ranked them the other way — which is why notes has its own', () => {
    // Not a claim about quality, just evidence the swap is load-bearing:
    // chat `concision` caps at 900 chars and `actionability` likes advice.
    const chat = scoreAndRank('make notes on modal analysis', [
      { agentNumber: 1, content: CHATTY_ANSWER },
      { agentNumber: 2, content: GOOD_NOTES },
    ]);
    const notesRun = scoreAndRank(
      'make notes on modal analysis',
      [
        { agentNumber: 1, content: CHATTY_ANSWER },
        { agentNumber: 2, content: GOOD_NOTES },
      ],
      { mode: 'notes', sourceText: SOURCE },
    );
    const gapChat =
      chat.matrix.find((m) => m.agentNumber === 2).totalScore - chat.matrix.find((m) => m.agentNumber === 1).totalScore;
    const gapNotes =
      notesRun.matrix.find((m) => m.agentNumber === 2).totalScore -
      notesRun.matrix.find((m) => m.agentNumber === 1).totalScore;
    expect(gapNotes).toBeGreaterThan(gapChat);
  });

  it('total scores respect the declared weights', () => {
    const criteria = buildNotesCriteria({ sourceText: SOURCE });
    const { matrix } = scoreAndRank('q', [{ agentNumber: 1, content: GOOD_NOTES }], {
      mode: 'notes',
      sourceText: SOURCE,
    });
    expect(matrix[0].totalScore).toBeCloseTo(Math.round(total(criteria, GOOD_NOTES, 'q') * 10) / 10, 5);
    expect(Object.keys(matrix[0].criteriaScores)).toEqual(Object.keys(score(criteria, GOOD_NOTES, 'q')));
  });
});

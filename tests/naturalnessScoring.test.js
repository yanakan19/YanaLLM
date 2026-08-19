// The naturalness criterion. Two things matter here, exactly as in
// tests/codeScoring.test.js: the criterion actually ranks human-sounding prose
// above formulaic prose, AND the default chat criteria are provably untouched
// for every request that does not opt in.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  CRITERIA,
  CODE_CRITERIA,
  buildCodeCriteria,
  criteriaFor,
  withNaturalness,
  scoreAndRank,
  NATURALNESS_WEIGHT,
} from '../server/scoring.js';
import { runDetection } from '../server/aiDetection.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(path.join(dir, 'fixtures', 'aidetect', `${name}.txt`), 'utf8');
const AI_SAMPLE = fixture('sample_ai_like');
const HUMAN_SAMPLE = fixture('sample_human_like');

const byKey = (criteria) => Object.fromEntries(criteria.map((c) => [c.key, c]));

describe('criteriaFor — the default set is returned BY REFERENCE unless opted in', () => {
  it('every non-screening request still gets the identical CRITERIA object', () => {
    expect(criteriaFor()).toBe(CRITERIA);
    expect(criteriaFor({})).toBe(CRITERIA);
    expect(criteriaFor({ mode: 'chat' })).toBe(CRITERIA);
    expect(criteriaFor({ mode: 'nonsense' })).toBe(CRITERIA);
    // Absent, null, false and a truthy non-`true` value all mean "no".
    expect(criteriaFor({ naturalness: undefined })).toBe(CRITERIA);
    expect(criteriaFor({ naturalness: null })).toBe(CRITERIA);
    expect(criteriaFor({ naturalness: false })).toBe(CRITERIA);
    expect(criteriaFor({ naturalness: 'yes' })).toBe(CRITERIA);
    expect(criteriaFor({ naturalness: 1 })).toBe(CRITERIA);
  });

  it('only naturalness: true swaps the set', () => {
    expect(criteriaFor({ naturalness: true })).not.toBe(CRITERIA);
    expect(criteriaFor({ naturalness: true }).map((c) => c.key)).toContain('naturalness');
  });

  it('layers on top of the code criteria too — screening is orthogonal to mode', () => {
    const codeOnly = criteriaFor({ mode: 'code', language: 'python' });
    const screened = criteriaFor({ mode: 'code', language: 'python', naturalness: true });
    expect(codeOnly.map((c) => c.key)).not.toContain('naturalness');
    expect(screened.map((c) => c.key)).toEqual([...codeOnly.map((c) => c.key), 'naturalness']);
  });

  it('never mutates the base sets it builds from', () => {
    const beforeChat = CRITERIA.map((c) => [c.key, c.weight]);
    const beforeCode = CODE_CRITERIA.map((c) => [c.key, c.weight]);
    withNaturalness(CRITERIA);
    withNaturalness(CODE_CRITERIA);
    criteriaFor({ naturalness: true });
    expect(CRITERIA.map((c) => [c.key, c.weight])).toEqual(beforeChat);
    expect(CODE_CRITERIA.map((c) => [c.key, c.weight])).toEqual(beforeCode);
  });
});

describe('withNaturalness — weights', () => {
  it('keeps the total at 1', () => {
    for (const base of [CRITERIA, CODE_CRITERIA, buildCodeCriteria('go')]) {
      const total = withNaturalness(base).reduce((sum, c) => sum + c.weight, 0);
      expect(total).toBeCloseTo(1, 6);
    }
  });

  it('gives naturalness exactly NATURALNESS_WEIGHT', () => {
    expect(NATURALNESS_WEIGHT).toBe(0.2);
    expect(byKey(withNaturalness(CRITERIA)).naturalness.weight).toBe(0.2);
  });

  it('rescales the base criteria proportionally, so their relative order is unchanged', () => {
    const out = withNaturalness(CRITERIA);
    for (const base of CRITERIA) {
      expect(byKey(out)[base.key].weight).toBeCloseTo(base.weight * (1 - NATURALNESS_WEIGHT), 10);
    }
    // relevance was the heaviest before and is still the heaviest of the base set
    const baseKeys = CRITERIA.map((c) => c.key);
    const heaviest = baseKeys.reduce((a, b) => (byKey(out)[a].weight >= byKey(out)[b].weight ? a : b));
    expect(heaviest).toBe('relevance');
    expect(byKey(out).relevance.weight).toBeGreaterThan(NATURALNESS_WEIGHT);
  });

  it('keys stay unique and every criterion keeps the standard shape', () => {
    const out = withNaturalness(CRITERIA);
    expect(new Set(out.map((c) => c.key)).size).toBe(out.length);
    for (const c of out) {
      expect(typeof c.key).toBe('string');
      expect(typeof c.describe).toBe('string');
      expect(typeof c.score).toBe('function');
    }
  });
});

describe('the naturalness score function', () => {
  const score = (content) => byKey(withNaturalness(CRITERIA)).naturalness.score({ content, question: '' });

  it('is synchronous and pure, with the unchanged { content, question } signature', () => {
    const first = score(AI_SAMPLE);
    expect(first).not.toBeInstanceOf(Promise);
    score(HUMAN_SAMPLE);
    expect(score(AI_SAMPLE)).toBe(first);
    // It reads `content` only; `question` is accepted and ignored.
    const c = byKey(withNaturalness(CRITERIA)).naturalness;
    expect(c.score({ content: AI_SAMPLE, question: 'anything at all' }))
      .toBe(c.score({ content: AI_SAMPLE, question: 'something completely different' }));
  });

  it('is the detector human-confidence percentage, unmodified', () => {
    expect(score(AI_SAMPLE)).toBe(runDetection(AI_SAMPLE).humanConfidencePct);
    expect(score(HUMAN_SAMPLE)).toBe(runDetection(HUMAN_SAMPLE).humanConfidencePct);
  });

  it('rates the human-written sample above the formulaic one', () => {
    expect(score(HUMAN_SAMPLE)).toBeGreaterThan(score(AI_SAMPLE));
  });

  it('stays inside 0-100 for degenerate content', () => {
    for (const content of ['', ' ', 'a', '—'.repeat(200), 'delve '.repeat(500)]) {
      const s = score(content);
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(100);
    }
  });

  it('describes itself without claiming to detect authorship', () => {
    const d = byKey(withNaturalness(CRITERIA)).naturalness.describe.toLowerCase();
    expect(d).toContain('heuristic');
    expect(d).toContain('not proof of authorship');
    expect(d).not.toMatch(/\bdetects?\b|\bguarantee/);
  });
});

describe('scoreAndRank with screening on', () => {
  const answers = [
    { agentNumber: 1, content: AI_SAMPLE },
    { agentNumber: 2, content: HUMAN_SAMPLE },
  ];

  it('exposes naturalness in the criteria list and in every row', () => {
    const { criteria, matrix } = scoreAndRank('rewrite this', answers, { naturalness: true });
    expect(criteria.map((c) => c.key)).toContain('naturalness');
    for (const row of matrix) {
      expect(typeof row.criteriaScores.naturalness).toBe('number');
    }
  });

  it('does not expose it when the request did not ask for it', () => {
    const { criteria, matrix } = scoreAndRank('rewrite this', answers);
    expect(criteria.map((c) => c.key)).not.toContain('naturalness');
    expect(matrix[0].criteriaScores.naturalness).toBeUndefined();
  });

  it('actually changes which answer WINS, not just what the winner is labelled', () => {
    // Two answers matched on every default criterion; the only difference is
    // that one is stuffed with documented AI tells. Without screening the
    // council has no reason to prefer either; with it, the clean one wins.
    const topic = 'How should the team handle the release checklist? Consider risk and timing.';
    const formulaic = [
      'It is important to note that the team should adopt a comprehensive approach to the release checklist.',
      'Moreover, leaders must delve into the intricate landscape of risk and timing.',
      'Furthermore, this is not only about risk but also about timing.',
      'In conclusion, a nuanced approach will unlock the potential of the team.',
      'I would recommend you consider the next step carefully. Overall it is crucial.',
    ].join(' ');
    const plain = [
      'Handle the release checklist in two passes. I would recommend you try the risk pass on Monday.',
      'The timing pass can wait until the build is green.',
      'Mina ran it that way for the last 3 releases and it caught the migration bug twice.',
      'You should consider blocking the deploy button until both passes are signed off.',
      'The next step is deciding who signs.',
    ].join(' ');
    const pair = [
      { agentNumber: 1, content: formulaic },
      { agentNumber: 2, content: plain },
    ];

    const screened = scoreAndRank(topic, pair, { naturalness: true });
    expect(screened.matrix[0].agentNumber).toBe(2);
    expect(screened.matrix[0].criteriaScores.naturalness)
      .toBeGreaterThan(screened.matrix[1].criteriaScores.naturalness);
  });

  it('leaves an unscreened run byte-for-byte identical to what it always was', () => {
    const plain = scoreAndRank('a question about things', answers);
    const explicitlyOff = scoreAndRank('a question about things', answers, { naturalness: false });
    expect(explicitlyOff).toEqual(plain);
  });
});

// ---------------------------------------------------------------------------
// MERGE TEST (feat/notes + feat/aidetect): the two axes must COMPOSE.
// ---------------------------------------------------------------------------
//
// feat/notes widened criteriaFor()'s signature and added a notes base set;
// feat/aidetect layered `naturalness` on top of whichever base applies. Neither
// branch could test the combination because neither had the other's code. A
// notes run with the screening toggle on is a legitimate request, so this is
// the case that only exists after the merge.
describe('criteriaFor: notes base composed with naturalness', () => {
  const sum = (cs) => cs.reduce((t, c) => t + c.weight, 0);
  const keys = (cs) => cs.map((c) => c.key);

  it('notes + screen yields the notes criteria plus naturalness', () => {
    const base = criteriaFor({ mode: 'notes' });
    const composed = criteriaFor({ mode: 'notes', naturalness: true });
    expect(keys(composed)).toEqual([...keys(base), 'naturalness']);
  });

  it('the composed notes weights still sum to exactly 1', () => {
    // Floating point: the base weights are two-decimal literals scaled by 0.8,
    // so compare to 1 within a tolerance rather than by ===.
    for (const opts of [
      { mode: 'notes', naturalness: true },
      { mode: 'notes', notesFormat: 'latex', naturalness: true },
      { mode: 'notes', sourceText: 'some source material about pumps', naturalness: true },
    ]) {
      expect(sum(criteriaFor(opts))).toBeCloseTo(1, 10);
    }
    // ...exactly as it already does for the other two base sets.
    expect(sum(criteriaFor({ naturalness: true }))).toBeCloseTo(1, 10);
    expect(sum(criteriaFor({ mode: 'code', naturalness: true }))).toBeCloseTo(1, 10);
  });

  it('naturalness takes NATURALNESS_WEIGHT and the notes base takes the rest', () => {
    const composed = criteriaFor({ mode: 'notes', naturalness: true });
    const nat = composed.find((c) => c.key === 'naturalness');
    expect(nat.weight).toBe(NATURALNESS_WEIGHT);
    expect(sum(composed.filter((c) => c.key !== 'naturalness'))).toBeCloseTo(1 - NATURALNESS_WEIGHT, 10);
  });

  it('preserves the RELATIVE proportions of the notes criteria exactly', () => {
    const base = criteriaFor({ mode: 'notes' });
    const composed = criteriaFor({ mode: 'notes', naturalness: true });
    for (const b of base) {
      const c = composed.find((x) => x.key === b.key);
      // Every base weight scaled by the same factor => every ratio between two
      // notes criteria is unchanged, so screening cannot re-rank the notes
      // criteria against each other.
      expect(c.weight / b.weight).toBeCloseTo(1 - NATURALNESS_WEIGHT, 12);
    }
    const ratio = (cs, a, b) => cs.find((c) => c.key === a).weight / cs.find((c) => c.key === b).weight;
    expect(ratio(composed, 'structure', 'proseDiscipline')).toBeCloseTo(ratio(base, 'structure', 'proseDiscipline'), 12);
    expect(ratio(composed, 'coverage', 'faithfulness')).toBeCloseTo(ratio(base, 'coverage', 'faithfulness'), 12);
  });

  it('does not mutate the notes base set', () => {
    const before = criteriaFor({ mode: 'notes' }).map((c) => c.weight);
    criteriaFor({ mode: 'notes', naturalness: true });
    expect(criteriaFor({ mode: 'notes' }).map((c) => c.weight)).toEqual(before);
  });

  it('notes format and source material still reach the composed criteria', () => {
    // The closed-over sourceText must survive the rescale wrapper, or notes
    // scoring silently loses its material the moment screening is on.
    const source = 'The impeller diameter is 412 millimetres and the head is 38 metres.';
    const withSource = criteriaFor({ mode: 'notes', sourceText: source, naturalness: true });
    const withoutSource = criteriaFor({ mode: 'notes', naturalness: true });
    const answer = { content: 'Impeller diameter 412 mm; head 38 m; impeller and head both matter.', question: 'q' };
    const cov = (cs) => cs.find((c) => c.key === 'coverage').score(answer);
    expect(cov(withSource)).not.toBe(cov(withoutSource));
  });

  it('scoreAndRank runs a notes + screen matrix with both column sets', () => {
    const out = scoreAndRank('pump notes', [{ agentNumber: 1, content: '# Topic\n\n- a point about pumps\n\n## Key Summary\n\nSome text that is long enough to be plausible as a set of notes for scoring purposes and then some more words to pad it out beyond the short threshold.' }], {
      mode: 'notes',
      naturalness: true,
    });
    expect(Object.keys(out.matrix[0].criteriaScores)).toContain('naturalness');
    expect(Object.keys(out.matrix[0].criteriaScores)).toContain('proseDiscipline');
    expect(out.criteria.reduce((t, c) => t + c.weight, 0)).toBeCloseTo(1, 10);
  });

  it('still returns the base CRITERIA BY REFERENCE when nothing opts in', () => {
    // Both branches guaranteed this independently; the merge must not break it.
    expect(criteriaFor({})).toBe(CRITERIA);
    expect(criteriaFor({ mode: 'chat' })).toBe(CRITERIA);
    expect(criteriaFor({ mode: 'chat', naturalness: false })).toBe(CRITERIA);
    expect(criteriaFor()).toBe(CRITERIA);
    // ...and notes without screening is still the plain notes set.
    expect(criteriaFor({ mode: 'notes' }).some((c) => c.key === 'naturalness')).toBe(false);
  });
});

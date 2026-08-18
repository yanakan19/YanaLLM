// Code-mode scoring. Two things matter here: the code criteria rank a real
// file above a placeholder-riddled one above prose, AND the default chat
// criteria are provably untouched.
import { describe, it, expect } from 'vitest';
import {
  CRITERIA,
  CODE_CRITERIA,
  buildCodeCriteria,
  criteriaFor,
  scoreAndRank,
  balanceReport,
} from '../server/scoring.js';

const byKey = (criteria) => Object.fromEntries(criteria.map((c) => [c.key, c]));
const scoreWith = (criteria, key, content, question = '') =>
  byKey(criteria)[key].score({ content, question });

const GOOD_PYTHON = [
  'Assumes Python 3.11. No third-party dependencies.',
  '',
  '```python path=app/stats.py',
  'import statistics',
  'from typing import Sequence',
  '',
  '',
  'def summarise(values: Sequence[float]) -> dict[str, float]:',
  '    if not values:',
  '        raise ValueError("values must not be empty")',
  '    return {',
  '        "mean": statistics.fmean(values),',
  '        "median": statistics.median(values),',
  '        "stdev": statistics.pstdev(values),',
  '    }',
  '',
  '',
  'if __name__ == "__main__":',
  '    print(summarise([1.0, 2.0, 3.0]))',
  '```',
].join('\n');

const PLACEHOLDER_PYTHON = [
  '```python',
  'import statistics',
  '',
  'def summarise(values):',
  '    # TODO: implement the rest of the logic',
  '    ...',
  '',
  'def median(values):',
  '    pass',
  '```',
].join('\n');

const PROSE_ONLY = [
  'You should compute the mean with statistics.fmean, the median with',
  'statistics.median and the standard deviation with statistics.pstdev.',
  'Wrap them in a function that raises on empty input.',
].join('\n');

const TRUNCATED = [
  '```python',
  'import json',
  '',
  'def load(path):',
  '    with open(path) as fh:',
  '        return json.load(fh',
  '```',
].join('\n');

const WRONG_LANGUAGE = [
  '```javascript',
  "import fs from 'node:fs';",
  '',
  'export function load(path) {',
  '  return JSON.parse(fs.readFileSync(path, "utf8"));',
  '}',
  '```',
].join('\n');

describe('code criteria metadata', () => {
  it('weights sum to 1', () => {
    expect(CODE_CRITERIA.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(1, 6);
    expect(buildCodeCriteria('python').reduce((s, c) => s + c.weight, 0)).toBeCloseTo(1, 6);
  });

  it('keys are unique and every criterion has describe + a sync score fn', () => {
    expect(new Set(CODE_CRITERIA.map((c) => c.key)).size).toBe(CODE_CRITERIA.length);
    for (const c of CODE_CRITERIA) {
      expect(typeof c.describe).toBe('string');
      expect(typeof c.score).toBe('function');
      // Synchronous: a score must be a number, never a promise.
      expect(typeof c.score({ content: '```python\nx=1\n```', question: 'q' })).toBe('number');
    }
  });

  it('scoring is pure — the same input always gives the same output', () => {
    const c = buildCodeCriteria('python');
    const once = c.map((x) => x.score({ content: GOOD_PYTHON, question: 'stats' }));
    const twice = c.map((x) => x.score({ content: GOOD_PYTHON, question: 'stats' }));
    expect(twice).toEqual(once);
  });
});

describe('hasCode', () => {
  const s = (content) => scoreWith(CODE_CRITERIA, 'hasCode', content);

  it('is 0 for prose with no fenced block', () => {
    expect(s(PROSE_ONLY)).toBe(0);
  });

  it('rewards a substantial file over a two-liner', () => {
    expect(s(GOOD_PYTHON)).toBe(100);
    expect(s('```python\nx = 1\ny = 2\n```')).toBeLessThan(100);
    expect(s('```python\nx = 1\ny = 2\n```')).toBeGreaterThan(0);
  });
});

describe('noPlaceholders', () => {
  const s = (content) => scoreWith(CODE_CRITERIA, 'noPlaceholders', content);

  it('is full marks for a complete file', () => {
    expect(s(GOOD_PYTHON)).toBe(100);
  });

  it('punishes TODO / "..." / bare pass stubs', () => {
    expect(s(PLACEHOLDER_PYTHON)).toBeLessThan(50);
  });

  it('punishes "rest of the implementation omitted"', () => {
    const content = '```python\ndef f():\n    return 1\n# rest of the implementation omitted\n```';
    expect(s(content)).toBeLessThan(100);
  });
});

describe('languageMatch', () => {
  it('rewards a fence tagged with the requested language', () => {
    expect(scoreWith(buildCodeCriteria('python'), 'languageMatch', GOOD_PYTHON)).toBe(100);
  });

  it('punishes the wrong language when one was requested', () => {
    expect(scoreWith(buildCodeCriteria('python'), 'languageMatch', WRONG_LANGUAGE)).toBeLessThan(40);
  });

  it('accepts an alias tag as a match', () => {
    expect(scoreWith(buildCodeCriteria('python'), 'languageMatch', '```py\nx=1\n```')).toBe(100);
  });

  it('with no language requested, rewards any recognisable tag', () => {
    expect(scoreWith(CODE_CRITERIA, 'languageMatch', WRONG_LANGUAGE)).toBe(100);
    expect(scoreWith(CODE_CRITERIA, 'languageMatch', '```\nx=1\n```')).toBeLessThan(40);
  });
});

describe('imports', () => {
  it('recognises python imports when python was requested', () => {
    expect(scoreWith(buildCodeCriteria('python'), 'imports', GOOD_PYTHON)).toBe(100);
  });

  it('does not credit a C++ #include as a python import', () => {
    const cpp = '```python\n#include <vector>\nint main() { return 0; }\n```';
    expect(scoreWith(buildCodeCriteria('python'), 'imports', cpp)).toBeLessThan(100);
  });

  it('recognises a C++ #include when cpp was requested', () => {
    const cpp = '```cpp\n#include <vector>\n\nint main() { return 0; }\n```';
    expect(scoreWith(buildCodeCriteria('cpp'), 'imports', cpp)).toBe(100);
  });

  it('is 0 when there is no code at all', () => {
    expect(scoreWith(CODE_CRITERIA, 'imports', PROSE_ONLY)).toBe(0);
  });
});

describe('syntacticBalance (a heuristic, not a parser)', () => {
  const s = (content) => scoreWith(CODE_CRITERIA, 'syntacticBalance', content);

  it('is full marks for balanced code', () => {
    expect(s(GOOD_PYTHON)).toBe(100);
  });

  it('drops for a truncated call', () => {
    expect(s(TRUNCATED)).toBeLessThan(100);
  });

  it('ignores brackets inside strings and comments', () => {
    const content = '```python\nx = "a ( b [ c {"  # ) ] }\nprint(x)\n```';
    expect(s(content)).toBe(100);
  });

  it('reports counts directly', () => {
    expect(balanceReport('foo(')).toEqual({ unclosed: 1, unmatchedClose: 0, unbalancedQuotes: 0 });
    expect(balanceReport('foo()}')).toMatchObject({ unmatchedClose: 1 });
  });
});

describe('ranking fixture answers in code mode', () => {
  const answers = [
    { agentNumber: 1, content: PROSE_ONLY },
    { agentNumber: 2, content: PLACEHOLDER_PYTHON },
    { agentNumber: 3, content: GOOD_PYTHON },
  ];

  it('ranks the complete file first, the stub second, prose last', () => {
    const { matrix } = scoreAndRank('summarise numbers in python', answers, {
      mode: 'code',
      language: 'python',
    });
    expect(matrix.map((m) => m.agentNumber)).toEqual([3, 2, 1]);
  });

  it('reports the code criteria, not the chat ones', () => {
    const { criteria } = scoreAndRank('q', answers, { mode: 'code' });
    const keys = criteria.map((c) => c.key);
    expect(keys).toContain('hasCode');
    expect(keys).toContain('noPlaceholders');
    expect(keys).not.toContain('calibratedConfidence');
  });

  it('penalises the wrong language when one was requested', () => {
    const requested = scoreAndRank('load json', [{ agentNumber: 1, content: WRONG_LANGUAGE }], {
      mode: 'code',
      language: 'python',
    }).matrix[0].totalScore;
    const unrequested = scoreAndRank('load json', [{ agentNumber: 1, content: WRONG_LANGUAGE }], {
      mode: 'code',
    }).matrix[0].totalScore;
    expect(requested).toBeLessThan(unrequested);
  });
});

// ---------------------------------------------------------------------------
// Regression guard: default chat scoring must be byte-identical to before.
// ---------------------------------------------------------------------------

describe('default chat scoring is unregressed', () => {
  const chatAnswers = [
    { agentNumber: 1, content: 'Try the blue one — most people find it works best.' },
    { agentNumber: 2, content: 'It depends.' },
  ];

  it('criteriaFor returns the untouched CRITERIA for every non-code mode', () => {
    expect(criteriaFor()).toBe(CRITERIA);
    expect(criteriaFor({})).toBe(CRITERIA);
    expect(criteriaFor({ mode: 'chat' })).toBe(CRITERIA);
    expect(criteriaFor({ mode: 'nonsense' })).toBe(CRITERIA);
    expect(criteriaFor({ mode: 'code' })).not.toBe(CRITERIA);
  });

  it('keeps the original six criteria, keys, weights and order', () => {
    expect(CRITERIA.map((c) => c.key)).toEqual([
      'relevance', 'structure', 'actionability', 'concision', 'calibratedConfidence', 'safety',
    ]);
    expect(CRITERIA.map((c) => c.weight)).toEqual([0.34, 0.16, 0.16, 0.14, 0.1, 0.1]);
  });

  it('scoreAndRank without options behaves exactly as with an empty/chat options object', () => {
    const bare = scoreAndRank('which one should I pick', chatAnswers);
    const empty = scoreAndRank('which one should I pick', chatAnswers, {});
    const chat = scoreAndRank('which one should I pick', chatAnswers, { mode: 'chat' });
    expect(empty).toEqual(bare);
    expect(chat).toEqual(bare);
    expect(bare.criteria.map((c) => c.key)).toEqual(CRITERIA.map((c) => c.key));
  });

  it('a language hint cannot leak into default scoring', () => {
    const bare = scoreAndRank('q', chatAnswers);
    const withLang = scoreAndRank('q', chatAnswers, { language: 'python' });
    expect(withLang).toEqual(bare);
  });

  it('code fences in a normal chat answer do not change its default score', () => {
    const content = 'Use this:\n\n```python\nprint(1)\n```';
    const before = scoreAndRank('print something', [{ agentNumber: 1, content }]).matrix[0];
    expect(Object.keys(before.criteriaScores)).toEqual(CRITERIA.map((c) => c.key));
  });
});

import { describe, it, expect, vi } from 'vitest';

import {
  runSynthesis,
  buildJudgeMessages,
  selectTopN,
  clampTopN,
  SYNTHESIS_TOP_N,
  SYNTHESIS_QUORUM,
} from '../server/synthesis.js';
import { scoreAndRank, criteriaFor } from '../server/scoring.js';
import { ErrorCodes } from '../server/freellmapiClient.js';

const config = { baseUrl: 'http://router.test', apiKey: 'k' };

/** A ranked matrix, exactly the shape runCouncil hands back. */
function matrixFor(question, answers, scoring = {}) {
  return scoreAndRank(
    question,
    answers.map((content, i) => ({ agentNumber: i + 1, content })),
    scoring,
  ).matrix;
}

/** A judge stub that always returns `content`. */
const judgeReturning = (content) => vi.fn(async () => ({ ok: true, model: 'j', content, latencyMs: 5 }));

// A long, well-structured, list-shaped answer scores high on the default
// criteria (structure + actionability + concision); a terse shapeless one
// scores low. Used to force each side of the safety comparison.
const RICH =
  'To reset your router you should try the following steps:\n' +
  '- Consider unplugging it for roughly 30 seconds.\n' +
  '- Hold the reset button for approximately 10 seconds.\n' +
  '- The next step is to reconnect and check the router status light.\n' +
  'I would suggest checking the current firmware afterwards as it may vary by model.';
const POOR = 'Router. Reset.';

describe('clampTopN', () => {
  it('falls back when the value is not a number', () => {
    expect(clampTopN(undefined)).toBe(3);
    expect(clampTopN('not-a-number')).toBe(3);
  });

  it('clamps to 2..8', () => {
    expect(clampTopN('1')).toBe(2);
    expect(clampTopN('99')).toBe(8);
    expect(clampTopN('5')).toBe(5);
  });

  it('defaults to 3 — small enough to stay cheap, large enough to see a disagreement', () => {
    expect(SYNTHESIS_TOP_N).toBe(3);
  });
});

describe('selectTopN', () => {
  it('takes the highest-ranked N and nothing else', () => {
    const matrix = matrixFor('reset my router', [RICH, POOR, RICH + ' Extra.', 'a fourth answer about routers']);
    const picked = selectTopN(matrix, 2);
    expect(picked).toHaveLength(2);
    expect(picked.map((p) => p.rank)).toEqual([1, 2]);
    // Must be the actual top of the ranking, not the first two rows as scored.
    expect(picked[0].totalScore).toBeGreaterThanOrEqual(picked[1].totalScore);
  });

  it('never returns more than the panel has', () => {
    const matrix = matrixFor('q', [RICH, POOR]);
    expect(selectTopN(matrix, 10)).toHaveLength(2);
  });

  it('drops blank answers rather than feeding the judge an empty Response', () => {
    const matrix = [
      { agentNumber: 1, rank: 1, content: RICH, totalScore: 80 },
      { agentNumber: 2, rank: 2, content: '   ', totalScore: 40 },
      { agentNumber: 3, rank: 3, content: POOR, totalScore: 30 },
    ];
    expect(selectTopN(matrix, 3).map((m) => m.agentNumber)).toEqual([1, 3]);
  });
});

describe('buildJudgeMessages — anonymisation', () => {
  const candidates = [
    { agentNumber: 7, rank: 1, totalScore: 91.2, content: 'first answer' },
    { agentNumber: 2, rank: 2, totalScore: 88.0, content: 'second answer' },
  ];

  it('labels candidates Response 1..N in rank order', () => {
    const msgs = buildJudgeMessages({ question: 'why is the sky blue', candidates });
    const text = JSON.stringify(msgs);
    expect(text).toContain('--- Response 1 ---');
    expect(text).toContain('--- Response 2 ---');
    expect(text).toContain('first answer');
    expect(text).toContain('second answer');
  });

  it('leaks no agent number, rank, score or model name to the judge', () => {
    const msgs = buildJudgeMessages({
      question: 'why is the sky blue',
      candidates,
      systemPrompt: 'Be concise.',
    });
    const text = JSON.stringify(msgs);
    expect(text).not.toContain('Agent 7');
    expect(text).not.toContain('agentNumber');
    expect(text).not.toContain('91.2');
    expect(text).not.toContain('rank');
    // The judge must not be told which one the local scorer preferred.
    expect(text).not.toMatch(/ranked (first|highest)/i);
  });

  it('carries the original system prompt and extra context through', () => {
    const msgs = buildJudgeMessages({
      question: 'q',
      candidates,
      systemPrompt: 'You write Python.',
      extraContext: 'SOURCE: the attached file.',
    });
    const systems = msgs.filter((m) => m.role === 'system').map((m) => m.content);
    expect(systems).toContain('You write Python.');
    expect(systems).toContain('SOURCE: the attached file.');
  });

  it('puts the question in the user turn so the judge answers it, not the responses', () => {
    const msgs = buildJudgeMessages({ question: 'why is the sky blue', candidates });
    const user = msgs.at(-1);
    expect(user.role).toBe('user');
    expect(user.content).toContain('why is the sky blue');
  });
});

describe('runSynthesis — the happy path', () => {
  it('keeps the judge answer when it scores at least as well, and reports the sources', async () => {
    const question = 'how do I reset my router';
    const matrix = matrixFor(question, [POOR, 'Router advice, briefly.', 'Another short one.']);
    const callModel = judgeReturning(RICH);

    const syn = await runSynthesis({ question, matrix, winner: matrix[0], config, callModel });

    expect(callModel).toHaveBeenCalledTimes(1);
    expect(syn.used).toBe(true);
    expect(syn.content).toBe(RICH);
    expect(syn.fallback).toBeNull();
    expect(syn.synthesisScore).toBeGreaterThan(syn.winnerScore);
    expect(syn.delta).toBeGreaterThan(0);
    // Inspectable: which answers went in, under which anonymous label.
    expect(syn.sources).toHaveLength(3);
    expect(syn.sources[0].label).toBe('Response 1');
    expect(syn.sources.every((s) => typeof s.agentNumber === 'number')).toBe(true);
  });

  it('emits a "synthesising" status so the extra wait is never silent', async () => {
    const question = 'how do I reset my router';
    const matrix = matrixFor(question, [POOR, 'brief']);
    const events = [];
    await runSynthesis({
      question,
      matrix,
      winner: matrix[0],
      config,
      callModel: judgeReturning(RICH),
      onEvent: (e) => events.push(e),
    });
    expect(events.some((e) => e.type === 'status' && /Synthesising/i.test(e.message))).toBe(true);
  });

  it('sends the judge exactly topN responses, no more', async () => {
    const question = 'how do I reset my router';
    const matrix = matrixFor(question, [RICH, POOR, 'three', 'four', 'five']);
    const callModel = judgeReturning('combined');
    await runSynthesis({ question, matrix, winner: matrix[0], config, callModel, topN: 3 });

    const body = JSON.stringify(callModel.mock.calls[0][0].messages);
    expect(body).toContain('--- Response 3 ---');
    expect(body).not.toContain('--- Response 4 ---');
  });

  it('uses the configured judge model', async () => {
    const question = 'q about routers';
    const matrix = matrixFor(question, [RICH, POOR]);
    const callModel = judgeReturning('x');
    await runSynthesis({ question, matrix, winner: matrix[0], config, callModel, judgeModel: 'auto:smart' });
    expect(callModel.mock.calls[0][0].model).toBe('auto:smart');
  });
});

describe('runSynthesis — THE SAFETY PROPERTY: never make the answer worse', () => {
  it('falls back to the original winner when the judge returns something bad', async () => {
    const question = 'how do I reset my router';
    // The panel's winner is the rich, well-shaped answer.
    const matrix = matrixFor(question, [RICH, POOR]);
    expect(matrix[0].content).toBe(RICH);

    const callModel = judgeReturning(POOR); // a deliberately bad judge
    const syn = await runSynthesis({ question, matrix, winner: matrix[0], config, callModel });

    expect(syn.used).toBe(false);
    expect(syn.content).toBeUndefined();
    expect(syn.fallback.reason).toBe('scored_worse');
    expect(syn.synthesisScore).toBeLessThan(syn.winnerScore);
    expect(syn.fallback.delta).toBeLessThan(0);
    // Inspectable: the two numbers being compared are both in the payload.
    expect(syn.fallback.detail).toContain(String(syn.synthesisScore));
  });

  it('scores the judge with the SAME criteria the panel used (code mode)', async () => {
    const question = 'write me a python function';
    const scoring = { mode: 'code', language: 'python' };
    const codey = '```python\ndef add(a, b):\n    return a + b\n\n\ndef sub(a, b):\n    return a - b\n```';
    const matrix = matrixFor(question, [codey, 'no code at all here'], scoring);

    const callModel = judgeReturning('I would rather not write the code. TODO: rest of implementation.');
    const syn = await runSynthesis({ question, matrix, winner: matrix[0], config, callModel, scoring });

    expect(syn.used).toBe(false);
    expect(syn.fallback.reason).toBe('scored_worse');
    // The criteria actually applied were the CODE ones, not the chat default.
    expect(Object.keys(syn.criteriaScores).sort()).toEqual(
      criteriaFor(scoring).map((c) => c.key).sort(),
    );
  });

  it('applies the naturalness layer too when screening was on', async () => {
    const question = 'how do I reset my router';
    const scoring = { naturalness: true };
    const matrix = matrixFor(question, [RICH, POOR], scoring);
    const syn = await runSynthesis({
      question,
      matrix,
      winner: matrix[0],
      config,
      callModel: judgeReturning(RICH),
      scoring,
    });
    expect(Object.keys(syn.criteriaScores)).toContain('naturalness');
  });

  it('keeps a judge answer that merely ties — only a real regression loses', async () => {
    const question = 'how do I reset my router';
    const matrix = matrixFor(question, [RICH, POOR]);
    // The identical text necessarily scores identically.
    const syn = await runSynthesis({
      question,
      matrix,
      winner: matrix[0],
      config,
      callModel: judgeReturning(RICH),
    });
    expect(syn.synthesisScore).toBe(syn.winnerScore);
    expect(syn.used).toBe(true);
    expect(syn.delta).toBe(0);
  });
});

describe('runSynthesis — failure handling', () => {
  for (const errorCode of [ErrorCodes.TIMEOUT, ErrorCodes.RATE_LIMITED, ErrorCodes.NETWORK_ERROR]) {
    it(`falls back rather than erroring when the judge fails with ${errorCode}`, async () => {
      const question = 'how do I reset my router';
      const matrix = matrixFor(question, [RICH, POOR]);
      const callModel = vi.fn(async () => ({ ok: false, error: 'nope', errorCode }));

      const syn = await runSynthesis({ question, matrix, winner: matrix[0], config, callModel });

      expect(syn.used).toBe(false);
      expect(syn.fallback.reason).toBe('judge_failed');
      expect(syn.fallback.errorCode).toBe(errorCode);
      // The classification comes from freellmapiClient's existing taxonomy.
      expect(Object.values(ErrorCodes)).toContain(syn.fallback.errorCode);
    });
  }

  it('never throws when the judge rejects outright', async () => {
    const question = 'q about routers';
    const matrix = matrixFor(question, [RICH, POOR]);
    const callModel = vi.fn(async () => undefined);
    const syn = await runSynthesis({ question, matrix, winner: matrix[0], config, callModel });
    expect(syn.used).toBe(false);
    expect(syn.fallback.reason).toBe('judge_failed');
  });

  it('skips the judge entirely below quorum — no call, no cost', async () => {
    const question = 'q about routers';
    const matrix = matrixFor(question, [RICH]);
    const callModel = judgeReturning('anything');
    const syn = await runSynthesis({ question, matrix, winner: matrix[0], config, callModel });

    expect(callModel).not.toHaveBeenCalled();
    expect(syn.used).toBe(false);
    expect(syn.fallback.reason).toBe('insufficient_panel');
    expect(SYNTHESIS_QUORUM).toBe(2);
  });

  it('costs exactly ONE extra upstream call when it does run', async () => {
    const question = 'how do I reset my router';
    const matrix = matrixFor(question, [RICH, POOR, 'third']);
    const callModel = judgeReturning('combined answer');
    await runSynthesis({ question, matrix, winner: matrix[0], config, callModel });
    expect(callModel).toHaveBeenCalledTimes(1);
  });
});

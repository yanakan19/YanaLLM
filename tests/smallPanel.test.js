// Vision narrows the panel from ~28 models to however many can see — often
// one or two. Everything downstream of the fan-out was written against a full
// panel, so this file pins the small-panel behaviour explicitly.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../server/freellmapiClient.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, callAgentModel: vi.fn() };
});

import { callAgentModel } from '../server/freellmapiClient.js';
import { runCouncil } from '../server/council.js';
import { scoreAndRank, CRITERIA } from '../server/scoring.js';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

describe('scoreAndRank — one survivor', () => {
  it('still ranks, scores and returns a usable winner', () => {
    const { criteria, matrix } = scoreAndRank('what colour is the cat', [
      { agentNumber: 1, content: 'The cat in the image is orange, with white paws.' },
    ]);

    expect(matrix).toHaveLength(1);
    expect(matrix[0].rank).toBe(1);
    expect(matrix[0].agentNumber).toBe(1);
    expect(typeof matrix[0].totalScore).toBe('number');
    expect(Number.isFinite(matrix[0].totalScore)).toBe(true);
    expect(Object.keys(matrix[0].criteriaScores).sort()).toEqual(CRITERIA.map((c) => c.key).sort());
    expect(criteria).toHaveLength(CRITERIA.length);
  });

  it('scores a lone answer identically to the same answer in a crowd', () => {
    const answer = { agentNumber: 2, content: 'Orange, roughly. I would recommend a better photo.' };
    const alone = scoreAndRank('cat colour', [answer]).matrix[0];
    const crowded = scoreAndRank('cat colour', [{ agentNumber: 1, content: 'no.' }, answer]).matrix.find(
      (m) => m.agentNumber === 2,
    );
    expect(alone.totalScore).toBe(crowded.totalScore);
    expect(alone.criteriaScores).toEqual(crowded.criteriaScores);
  });
});

describe('runCouncil — single-model panel', () => {
  beforeEach(() => {
    callAgentModel.mockReset();
  });

  it('returns that model as the winner with honest counts', async () => {
    callAgentModel.mockResolvedValue({ ok: true, model: 'gemini-2.5-flash', content: 'An orange cat.' });

    const result = await runCouncil({
      question: 'what is in this image?',
      images: [PNG],
      config: { baseUrl: 'http://router.test', apiKey: 'k', models: ['gemini-2.5-flash'] },
    });

    expect(callAgentModel).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    expect(result.agentCount).toBe(1);
    expect(result.respondedCount).toBe(1);
    expect(result.failedCount).toBe(0);
    expect(result.matrix).toHaveLength(1);
    expect(result.winner).toBe(result.matrix[0]);
    expect(result.winner.rank).toBe(1);
    expect(result.winner.content).toBe('An orange cat.');
  });

  it('reports a total failure cleanly when the only vision model fails', async () => {
    callAgentModel.mockResolvedValue({ ok: false, model: 'gemini-2.5-flash', error: 'HTTP 429', errorCode: 'rate_limited' });

    const result = await runCouncil({
      question: 'q',
      images: [PNG],
      config: { baseUrl: 'http://router.test', apiKey: 'k', models: ['gemini-2.5-flash'] },
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('no_agents_responded');
    expect(result.failureCounts).toEqual({ rate_limited: 1 });
  });

  it('says "vision-capable agent", singular, in the status line', async () => {
    callAgentModel.mockResolvedValue({ ok: true, model: 'm', content: 'an answer here' });
    const events = [];

    await runCouncil({
      question: 'q',
      images: [PNG],
      config: { baseUrl: 'http://router.test', apiKey: 'k', models: ['gemini-2.5-flash'] },
      onEvent: (e) => events.push(e),
    });

    const statuses = events.filter((e) => e.type === 'status').map((e) => e.message);
    expect(statuses).toContain('Consulting our 1 vision-capable agent…');
  });

  it('keeps the original wording when no images are attached', async () => {
    callAgentModel.mockResolvedValue({ ok: true, model: 'm', content: 'an answer here' });
    const events = [];

    await runCouncil({
      question: 'q',
      config: { baseUrl: 'http://router.test', apiKey: 'k', models: ['a', 'b'] },
      onEvent: (e) => events.push(e),
    });

    const statuses = events.filter((e) => e.type === 'status').map((e) => e.message);
    expect(statuses).toContain('Consulting our 2 agents…');
  });

  it('builds multimodal content only when images are present', async () => {
    callAgentModel.mockResolvedValue({ ok: true, model: 'm', content: 'an answer here' });
    const config = { baseUrl: 'http://router.test', apiKey: 'k', models: ['gemini-2.5-flash'] };

    await runCouncil({ question: 'plain', config });
    expect(callAgentModel.mock.calls[0][0].messages.at(-1).content).toBe('plain');

    await runCouncil({ question: 'with image', images: [PNG], config });
    expect(callAgentModel.mock.calls[1][0].messages.at(-1).content).toEqual([
      { type: 'text', text: 'with image' },
      { type: 'image_url', image_url: { url: PNG } },
    ]);
  });
});

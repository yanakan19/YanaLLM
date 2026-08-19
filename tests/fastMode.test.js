import { describe, it, expect, vi } from 'vitest';

import { runFast, FAST_MODEL, FAST_FALLBACK_MODEL } from '../server/fastMode.js';
import { ErrorCodes } from '../server/freellmapiClient.js';

const config = { baseUrl: 'http://router.test', apiKey: 'k' };
const ok = (content) => ({ ok: true, model: 'm', content, routedVia: 'some-real-model', latencyMs: 120 });

describe('runFast — routing', () => {
  it('defaults to the router\'s own speed strategy rather than our own latency tracking', () => {
    // Verified against the checked-out router build: proxy.ts isAutoModel()
    // accepts any `auto:<suffix>` and router.ts GLOBAL_SORT_ALIASES maps
    // fast|fastest|speed onto the live speed sort.
    expect(FAST_MODEL).toBe('auto:fast');
  });

  it('makes exactly ONE upstream call', async () => {
    const callModel = vi.fn(async () => ok('quick answer'));
    await runFast({ question: 'hi', config, callModel });
    expect(callModel).toHaveBeenCalledTimes(1);
  });

  it('asks for the fast virtual model', async () => {
    const callModel = vi.fn(async () => ok('quick answer'));
    await runFast({ question: 'hi', config, callModel });
    expect(callModel.mock.calls[0][0].model).toBe('auto:fast');
  });

  it('carries system prompt and extra context, so grounding still applies', async () => {
    const callModel = vi.fn(async () => ok('a'));
    await runFast({
      question: 'summarise it',
      config,
      callModel,
      systemPrompt: 'Be terse.',
      extraContext: 'FILE: notes.txt\nhello',
    });
    const { messages } = callModel.mock.calls[0][0];
    expect(messages.filter((m) => m.role === 'system').map((m) => m.content)).toEqual([
      'Be terse.',
      'FILE: notes.txt\nhello',
    ]);
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'summarise it' });
  });

  it('sends images as multimodal parts, exactly as the council does', async () => {
    const callModel = vi.fn(async () => ok('a cat'));
    await runFast({ question: 'what is this', images: ['data:image/png;base64,AAA'], config, callModel });
    const user = callModel.mock.calls[0][0].messages.at(-1);
    expect(Array.isArray(user.content)).toBe(true);
    expect(user.content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } });
  });
});

describe('runFast — payload shape', () => {
  it('says council: false so no client renders a scoring matrix', async () => {
    const res = await runFast({ question: 'hi', config, callModel: async () => ok('answer') });
    expect(res.ok).toBe(true);
    expect(res.council).toBe(false);
    expect(res.mode).toBe('fast');
    expect(res.scored).toBe(false);
    expect(res.synthesised).toBe(false);
    expect(res.agentCount).toBe(1);
  });

  it('has no matrix, no criteria and no rank', async () => {
    const res = await runFast({ question: 'hi', config, callModel: async () => ok('answer') });
    expect(res.matrix).toBeUndefined();
    expect(res.criteria).toBeUndefined();
    expect(res.winner.rank).toBeUndefined();
    expect(res.winner.totalScore).toBeUndefined();
  });

  it('exposes the answer under winner.content, like the council result', async () => {
    const res = await runFast({ question: 'hi', config, callModel: async () => ok('the answer') });
    expect(res.winner.content).toBe('the answer');
  });

  it('reports which model the router actually landed on', async () => {
    const res = await runFast({ question: 'hi', config, callModel: async () => ok('a') });
    expect(res.routedVia).toBe('some-real-model');
    expect(res.latencyMs).toBe(120);
  });
});

describe('runFast — failure handling', () => {
  it('degrades to plain auto when the router does not know auto:fast', async () => {
    const callModel = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "Profile 'fast' not found", errorCode: ErrorCodes.BAD_REQUEST })
      .mockResolvedValueOnce(ok('answer from auto'));

    const res = await runFast({ question: 'hi', config, callModel });

    expect(callModel).toHaveBeenCalledTimes(2);
    expect(callModel.mock.calls[1][0].model).toBe(FAST_FALLBACK_MODEL);
    expect(res.ok).toBe(true);
    expect(res.attemptedModels).toEqual(['auto:fast', 'auto']);
  });

  it('does not retry on a rate limit — that is not a "model does not exist" signal', async () => {
    const callModel = vi.fn(async () => ({ ok: false, error: '429', errorCode: ErrorCodes.RATE_LIMITED }));
    const res = await runFast({ question: 'hi', config, callModel });
    expect(callModel).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(ErrorCodes.RATE_LIMITED);
    expect(res.council).toBe(false);
  });

  it('does not loop when the fallback model itself is what was asked for', async () => {
    const callModel = vi.fn(async () => ({ ok: false, error: 'no', errorCode: ErrorCodes.BAD_REQUEST }));
    await runFast({ question: 'hi', config, callModel, model: 'auto' });
    expect(callModel).toHaveBeenCalledTimes(1);
  });

  it('never throws', async () => {
    const res = await runFast({
      question: 'hi',
      config,
      callModel: async () => ({ ok: false, error: 'boom', errorCode: ErrorCodes.NETWORK_ERROR }),
    });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('boom');
  });
});

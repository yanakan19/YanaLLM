// The seams that only exist BECAUSE feat/synth and feat/memory were merged
// into the same /api/chat route. Neither branch could have written these:
// each one's tests pass on its own branch and would still pass with the other
// half of the integration silently broken.
//
// Two decisions are pinned here, both made during the merge:
//
//   1. A FAST-MODE turn is still a turn. It makes one model call and skips the
//      council entirely, but inside a remembered conversation it must read the
//      history and write its own turn back — otherwise the transcript grows a
//      hole and the turn counter skips a number. Synth's fast path `return`s
//      early, straight over the block memory had put at the bottom of the
//      route, so persistence was lifted into a closure both exits call.
//
//   2. When SYNTHESIS replaces the winner, the synthesised text — synth's
//      `finalContent` — is what gets persisted, NOT `result.winner.content`.
//      Persisting the raw winner would mean the next turn's history quotes an
//      answer the user was never shown.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../server/council.js', () => ({ runCouncil: vi.fn() }));
vi.mock('../server/fastMode.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runFast: vi.fn() };
});
vi.mock('../server/synthesis.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runSynthesis: vi.fn() };
});

const { runCouncil } = await import('../server/council.js');
const { runFast } = await import('../server/fastMode.js');
const { runSynthesis } = await import('../server/synthesis.js');
const { app, resetRateLimiters, conversationStore } = await import('../server/index.js');

let base;
let server;

beforeEach(async () => {
  resetRateLimiters();
  process.env.FREELLMAPI_BASE_URL = 'http://router.test';
  process.env.FREELLMAPI_API_KEY = 'key';
  runCouncil.mockReset();
  runFast.mockReset();
  runSynthesis.mockReset();

  runCouncil.mockImplementation(async () => ({
    ok: true,
    winner: { agentNumber: 7, rank: 1, content: 'the panel winner', criteriaScores: {} },
    criteria: [],
    matrix: [{ agentNumber: 7, rank: 1, total: 10, criteriaScores: {} }],
    agentCount: 3,
    respondedCount: 3,
    failedCount: 0,
    failureCounts: {},
  }));

  runFast.mockImplementation(async () => ({
    ok: true,
    council: false,
    mode: 'fast',
    agentCount: 1,
    respondedCount: 1,
    failedCount: 0,
    scored: false,
    synthesised: false,
    requestedModel: 'auto:fast',
    attemptedModels: ['auto:fast'],
    routedVia: 'stub-fast',
    latencyMs: 12,
    winner: { content: 'the one fast answer' },
  }));

  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  for (const c of conversationStore.list()) conversationStore.remove(c.id);
  await new Promise((resolve) => server.close(resolve));
});

const json = (path, options) =>
  fetch(`${base}${path}`, options).then(async (res) => ({ res, body: await res.json().catch(() => null) }));
const newConversation = async () =>
  (
    await json('/api/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
  ).body.conversation.id;

async function chat(body) {
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) return { res, events: [] };
  const text = await res.text();
  const events = text
    .split('\n\n')
    .filter((l) => l.trim().startsWith('data:'))
    .map((l) => JSON.parse(l.trim().slice(5)));
  return { res, events };
}

describe('fast mode inside a remembered conversation', () => {
  it('persists the turn — one call, no council, but still a turn on the record', async () => {
    const id = await newConversation();
    const { events } = await chat({ message: 'quick one', mode: 'fast', conversationId: id });

    // It really was the single-call path, not the council.
    expect(runFast).toHaveBeenCalledTimes(1);
    expect(runCouncil).not.toHaveBeenCalled();
    const result = events.find((e) => e.type === 'result').result;
    expect(result.council).toBe(false);

    // ...and it was written down. This is the whole bug: synth's early
    // `return` used to jump over memory's persistence block entirely.
    const conv = (await json(`/api/conversations/${id}`)).body.conversation;
    expect(conv.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'quick one'],
      ['assistant', 'the one fast answer'],
    ]);
    // No panel, so no agent number is claimed — but the run row records that
    // this turn was a fast one.
    expect(conv.messages[1].meta?.agentNumber).toBeUndefined();
    expect(conv.messages[1].meta?.council).toBe(false);
    expect(conv.runs.at(-1).mode).toBe('fast');
  });

  it('reads the history it was given and does not skip a turn number', async () => {
    const id = await newConversation();
    await chat({ message: 'first, council', conversationId: id });
    await chat({ message: 'second, fast', mode: 'fast', conversationId: id });
    await chat({ message: 'third, council', conversationId: id });

    const conv = (await json(`/api/conversations/${id}`)).body.conversation;
    expect(conv.messages.map((m) => m.turn)).toEqual([0, 0, 1, 1, 2, 2]);

    // The fast turn SAW turn 0 (history reached runFast's prompt)...
    const fastContext = runFast.mock.calls[0][0].extraContext ?? '';
    expect(fastContext).toContain('first, council');

    // ...and the council turn that followed SAW the fast turn's answer, so
    // the fast turn is not a hole in the transcript.
    const thirdContext = runCouncil.mock.calls.at(-1)[0].extraContext ?? '';
    expect(thirdContext).toContain('second, fast');
    expect(thirdContext).toContain('the one fast answer');
  });
});

describe('synthesis inside a remembered conversation', () => {
  it('persists the SYNTHESISED answer, not the raw panel winner', async () => {
    runSynthesis.mockResolvedValue({
      used: true,
      content: 'the judge combined answer',
      judgeModel: 'auto:smart',
      topN: 3,
    });

    const id = await newConversation();
    const { events } = await chat({ message: 'combine these', synthesize: true, conversationId: id });

    const result = events.find((e) => e.type === 'result').result;
    // The matrix still belongs to the panel — synthesis never rewrites it.
    expect(result.winner.content).toBe('the panel winner');
    expect(result.synthesis.used).toBe(true);

    const conv = (await json(`/api/conversations/${id}`)).body.conversation;
    const assistant = conv.messages.find((m) => m.role === 'assistant');
    // THE POINT: what the user read is what was stored.
    expect(assistant.content).toBe('the judge combined answer');
    expect(assistant.content).not.toBe('the panel winner');
    expect(assistant.meta.synthesised).toBe(true);
    expect(conv.runs.at(-1).flags.synthesis).toBe(true);
  });

  it('falls back to the winner when the judge scored worse, and stores THAT', async () => {
    runSynthesis.mockResolvedValue({ used: false, reason: 'scored_worse', content: 'a weaker answer' });

    const id = await newConversation();
    await chat({ message: 'combine these', synthesize: true, conversationId: id });

    const conv = (await json(`/api/conversations/${id}`)).body.conversation;
    const assistant = conv.messages.find((m) => m.role === 'assistant');
    expect(assistant.content).toBe('the panel winner');
    expect(assistant.meta.synthesised).toBeUndefined();
    expect(conv.runs.at(-1).flags.synthesis).toBe(false);
  });

  it('replays the synthesised text as history on the next turn', async () => {
    runSynthesis.mockResolvedValue({ used: true, content: 'the judge combined answer' });

    const id = await newConversation();
    await chat({ message: 'turn one', synthesize: true, conversationId: id });
    await chat({ message: 'turn two', conversationId: id });

    const context = runCouncil.mock.calls.at(-1)[0].extraContext ?? '';
    expect(context).toContain('the judge combined answer');
    expect(context).not.toContain('the panel winner');
  });
});

describe('history budget and the judge call', () => {
  it('gives the judge the same assembled context the panel got, history included', async () => {
    runSynthesis.mockResolvedValue({ used: true, content: 'combined' });

    const id = await newConversation();
    await chat({ message: 'turn one', conversationId: id });
    await chat({ message: 'turn two', synthesize: true, conversationId: id });

    const councilArgs = runCouncil.mock.calls.at(-1)[0];
    const judgeArgs = runSynthesis.mock.calls.at(-1)[0];
    // Not a second, differently-grounded prompt: the judge reads exactly what
    // the panel read. History is reserved budget, so it does not shrink the
    // panel's evidence to pay for the judge either.
    expect(judgeArgs.extraContext).toBe(councilArgs.extraContext);
    expect(judgeArgs.systemPrompt).toBe(councilArgs.systemPrompt);
    expect(judgeArgs.extraContext).toContain('turn one');
  });
});

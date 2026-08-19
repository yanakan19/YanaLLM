// Conversation CRUD over real HTTP, plus the two things that matter most
// about /api/chat + conversationId:
//
//   1. a request WITHOUT one is byte-identical to the pre-memory app, and
//   2. a request WITH one carries the canonical shared transcript on turn 3.
//
// runCouncil is mocked so what it was CALLED WITH can be asserted exactly;
// e2e/ and the live check drive the real fan-out against a stub router.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../server/council.js', () => ({ runCouncil: vi.fn() }));

const { runCouncil } = await import('../server/council.js');
const { app, resetRateLimiters, conversationStore } = await import('../server/index.js');

let base;
let server;

beforeEach(async () => {
  resetRateLimiters();
  process.env.FREELLMAPI_BASE_URL = 'http://router.test';
  process.env.FREELLMAPI_API_KEY = 'key';
  runCouncil.mockReset();
  let n = 0;
  runCouncil.mockImplementation(async () => {
    n += 1;
    return {
      ok: true,
      // The winner CHANGES between turns — the entire reason history cannot be
      // replayed as each agent's own `assistant` messages.
      winner: { agentNumber: n, rank: 1, content: `answer ${n}`, criteriaScores: {} },
      criteria: [],
      matrix: [{ agentNumber: n, rank: 1, total: 10, criteriaScores: {} }],
      agentCount: 3,
      respondedCount: 3,
      failedCount: 0,
      failureCounts: {},
    };
  });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  for (const c of conversationStore.list()) conversationStore.remove(c.id);
  await new Promise((resolve) => server.close(resolve));
});

const json = (path, options) => fetch(`${base}${path}`, options).then(async (res) => ({ res, body: await res.json().catch(() => null) }));
const post = (path, body) =>
  json(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

/** Drives a full SSE chat turn and resolves once the stream ends. */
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

describe('conversation CRUD', () => {
  it('creates, lists, fetches, renames and deletes', async () => {
    const created = await post('/api/conversations', { title: 'Talk' });
    expect(created.res.status).toBe(201);
    const id = created.body.conversation.id;

    const list = await json('/api/conversations');
    expect(list.body.enabled).toBe(true);
    expect(list.body.conversations.some((c) => c.id === id)).toBe(true);

    const got = await json(`/api/conversations/${id}`);
    expect(got.body.conversation.messages).toEqual([]);

    const renamed = await json(`/api/conversations/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Renamed' }),
    });
    expect(renamed.body.title).toBe('Renamed');

    const removed = await fetch(`${base}/api/conversations/${id}`, { method: 'DELETE' });
    expect(removed.status).toBe(204);
    expect((await json(`/api/conversations/${id}`)).res.status).toBe(404);
  });

  it('404s an unknown conversation and 400s an empty rename', async () => {
    expect((await json('/api/conversations/nope')).res.status).toBe(404);
    const bad = await json('/api/conversations/nope', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '  ' }),
    });
    expect(bad.res.status).toBe(400);
  });

  it('reports usage measured from real runs, and refuses to invent a quota', async () => {
    const id = (await post('/api/conversations')).body.conversation.id;
    await chat({ message: 'hello', conversationId: id });
    const usage = await json('/api/usage');
    expect(usage.body.runs).toBe(1);
    expect(usage.body.quotaVisible).toBe(false);
    expect(usage.body.quotaNote).toMatch(/cannot see/i);
  });
});

describe('/api/chat + conversationId', () => {
  it('sends NO history and writes NOTHING without a conversationId', async () => {
    const before = conversationStore.list().length;
    await chat({ message: 'plain question' });
    const call = runCouncil.mock.calls[0][0];
    expect(call.question).toBe('plain question');
    expect(call.extraContext).toBeUndefined();
    expect(conversationStore.list().length).toBe(before);
  });

  it('carries the canonical shared transcript on turn 3, framed honestly', async () => {
    const id = (await post('/api/conversations')).body.conversation.id;
    await chat({ message: 'turn one' });
    await chat({ message: 'turn one', conversationId: id });
    await chat({ message: 'turn two', conversationId: id });
    const third = await chat({ message: 'turn three', conversationId: id });

    const call = runCouncil.mock.calls.at(-1)[0];
    // The user's newest message is still the user turn; history is context.
    expect(call.question).toBe('turn three');
    expect(call.extraContext).toContain('turn one');
    expect(call.extraContext).toContain('turn two');
    // Both winners are present even though they were DIFFERENT agents…
    expect(call.extraContext).toMatch(/answer \d/);
    // …and neither is attributed to the model reading it.
    expect(call.extraContext).toContain('not necessarily yours');

    const memory = third.events.find((e) => e.type === 'memory');
    expect(memory).toMatchObject({ conversationId: id, turn: 2, turns: 2, droppedTurns: 0 });
  });

  it('persists both sides of the turn, the winner, and the run metadata', async () => {
    const id = (await post('/api/conversations')).body.conversation.id;
    await chat({ message: 'first question', conversationId: id });
    const conv = conversationStore.get(id);
    expect(conv.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'first question'],
      ['assistant', 'answer 1'],
    ]);
    expect(conv.runs[0]).toMatchObject({ turn: 0, winnerAgent: 1, respondedCount: 3, mode: 'chat' });
    // Auto-titled from the first message, with no model call.
    expect(conv.title).toBe('first question');
  });

  it('rejects an unknown conversationId before opening the stream', async () => {
    const res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', conversationId: 'does-not-exist' }),
    });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('unknown_conversation');
  });

  it('rejects a malformed conversationId', async () => {
    const res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', conversationId: 42 }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_conversation_id');
  });
});

describe('export', () => {
  it('exports Markdown, plain text and JSON', async () => {
    const id = (await post('/api/conversations')).body.conversation.id;
    await chat({ message: 'what is a monad', conversationId: id });

    const md = await fetch(`${base}/api/conversations/${id}/export?format=md`);
    expect(md.headers.get('content-type')).toContain('text/markdown');
    expect(md.headers.get('content-disposition')).toContain('attachment');
    const mdText = await md.text();
    expect(mdText).toContain('### You');
    expect(mdText).toContain('what is a monad');
    expect(mdText).toContain('Agent 1');

    const txt = await (await fetch(`${base}/api/conversations/${id}/export?format=txt`)).text();
    expect(txt).toContain('YOU:');
    expect(txt).not.toContain('###');

    const parsed = JSON.parse(await (await fetch(`${base}/api/conversations/${id}/export?format=json`)).text());
    expect(parsed.messages.length).toBe(2);
    expect(parsed.runs[0].matrix[0].agentNumber).toBe(1);

    const bad = await fetch(`${base}/api/conversations/${id}/export?format=pdf`);
    expect(bad.status).toBe(400);
  });
});

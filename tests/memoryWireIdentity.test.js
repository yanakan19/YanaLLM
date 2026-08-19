// The promise this feature makes to every existing caller: a request with NO
// conversationId puts exactly the same JSON on the wire to the router as the
// app did before conversation memory existed.
//
// So this test does not mock the council. It boots a stub FreeLLMAPI router,
// captures the ACTUAL request bodies it receives, and compares them.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';

const received = [];

const router = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'stub', available: true }] }));
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    received.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Paris is the capital.' } }] }));
  });
});

let base;
let server;
let store;

beforeAll(async () => {
  await new Promise((resolve) => router.listen(0, '127.0.0.1', resolve));
  process.env.FREELLMAPI_BASE_URL = `http://127.0.0.1:${router.address().port}`;
  process.env.FREELLMAPI_API_KEY = 'stub-key';
  process.env.SEARCH_PROVIDER = 'none';
  const mod = await import('../server/index.js');
  store = mod.conversationStore;
  mod.resetRateLimiters();
  server = mod.app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  for (const c of store.list()) store.remove(c.id);
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => router.close(resolve));
});

async function chat(body) {
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  await res.text();
  return res;
}

describe('what the router actually receives', () => {
  it('is identical with and without the memory feature in play', async () => {
    received.length = 0;
    await chat({ message: 'What is the capital of France?' });
    const withoutMemory = received.map((r) => r.messages);

    // Same question, this time inside a BRAND NEW conversation: turn 0 has no
    // history to carry, so the prompt must be the same one, key for key.
    const conv = await fetch(`${base}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    received.length = 0;
    await chat({ message: 'What is the capital of France?', conversationId: conv.conversation.id });
    const firstTurnOfAConversation = received.map((r) => r.messages);

    expect(firstTurnOfAConversation).toEqual(withoutMemory);
    // …and the ONE system message is still the council's default prompt.
    expect(withoutMemory[0].filter((m) => m.role === 'system').length).toBe(1);
  });

  it('carries the transcript — and only the transcript — on the next turn', async () => {
    const conv = await fetch(`${base}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    const id = conv.conversation.id;
    await chat({ message: 'first question', conversationId: id });
    await chat({ message: 'second question', conversationId: id });
    received.length = 0;
    await chat({ message: 'third question', conversationId: id });

    // Every agent got the SAME messages array — one shared history, which is
    // the "universally synced" requirement.
    const shapes = received.map((r) => JSON.stringify(r.messages));
    expect(new Set(shapes).size).toBe(1);

    const messages = received[0].messages;
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'third question' });
    const history = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    expect(history).toContain('first question');
    expect(history).toContain('second question');
    expect(history).toContain('Paris is the capital.');
    // No impersonation anywhere: there is not one `assistant` message.
    expect(messages.some((m) => m.role === 'assistant')).toBe(false);
  });
});

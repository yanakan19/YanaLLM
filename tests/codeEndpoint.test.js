// HTTP-level cover for code mode: boots the real express app on an ephemeral
// port (same pattern as tests/endpoints.test.js) with the router client
// mocked, so a full request produces a real SSE stream without a live router.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

// Partial mock: server/index.js now also pulls in imageClient.js (feat/imagegen),
// which re-exports ErrorCodes from this module — a wholesale mock would erase it.
vi.mock('../server/freellmapiClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  callAgentModel: vi.fn(),
  probeRouter: vi.fn(async () => ({ reachable: true, checkedAt: Date.now(), latencyMs: 1 })),
}));

import { callAgentModel } from '../server/freellmapiClient.js';
import { app } from '../server/index.js';

const CODE_ANSWER = [
  'Python 3.11, standard library only.',
  '',
  '```python path=app/greet.py',
  'import sys',
  '',
  '',
  'def greet(name: str) -> str:',
  '    return f"hello, {name}"',
  '',
  '',
  'if __name__ == "__main__":',
  '    print(greet(sys.argv[1] if len(sys.argv) > 1 else "world"))',
  '```',
  '',
  '```python path=tests/test_greet.py',
  'from app.greet import greet',
  '',
  '',
  'def test_greet():',
  '    assert greet("yana") == "hello, yana"',
  '```',
].join('\n');

let base;
let server;

beforeAll(async () => {
  process.env.FREELLMAPI_BASE_URL = 'http://router.test';
  process.env.FREELLMAPI_API_KEY = 'test-key';
  callAgentModel.mockImplementation(async ({ model }) => ({ ok: true, model, content: CODE_ANSWER }));
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  delete process.env.FREELLMAPI_BASE_URL;
  delete process.env.FREELLMAPI_API_KEY;
  await new Promise((resolve) => server.close(resolve));
});

const post = (body) =>
  fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

/** Drain an SSE response into the list of parsed events. */
async function readEvents(res) {
  const text = await res.text();
  return text
    .split('\n\n')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith('data:'))
    .map((chunk) => JSON.parse(chunk.slice(5).trim()));
}

describe('POST /api/chat — code mode validation', () => {
  it('rejects an unknown mode with 400', async () => {
    const res = await post({ message: 'hi', mode: 'run' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('invalid_mode');
  });

  it('rejects an unknown language with 400 and lists the allowlist', async () => {
    const res = await post({ message: 'hi', mode: 'code', language: 'cobol' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('unsupported_language');
    expect(Array.isArray(body.supportedLanguages)).toBe(true);
    expect(body.supportedLanguages).toContain('cpp');
  });
});

describe('POST /api/chat — code mode happy path', () => {
  it('streams a result carrying the parsed files', async () => {
    const res = await post({ message: 'write a greet script', mode: 'code', language: 'python' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);

    const events = await readEvents(res);
    const final = events.find((e) => e.type === 'result');
    expect(final).toBeTruthy();
    expect(final.result.ok).toBe(true);

    expect(final.result.code).toBeTruthy();
    expect(final.result.code.requestedLanguage).toBe('python');
    expect(final.result.code.executed).toBe(false);
    expect(final.result.code.prose).toContain('standard library');

    const blocks = final.result.code.blocks;
    expect(blocks).toHaveLength(2);
    expect(blocks.map((b) => b.fileName)).toEqual(['app/greet.py', 'tests/test_greet.py']);
    expect(blocks[0].language).toBe('python');
    expect(blocks[0].code).toContain('def greet');
  });

  it('uses the code criteria in the scoring matrix', async () => {
    const res = await post({ message: 'write a greet script', mode: 'code', language: 'python' });
    const events = await readEvents(res);
    const final = events.find((e) => e.type === 'result');
    const keys = final.result.criteria.map((c) => c.key);
    expect(keys).toContain('hasCode');
    expect(keys).toContain('languageMatch');
    expect(keys).not.toContain('calibratedConfidence');
  });

  it('sends the code system prompt to every agent', async () => {
    callAgentModel.mockClear();
    await readEvents(await post({ message: 'write a greet script', mode: 'code', language: 'cpp' }));
    const [firstCall] = callAgentModel.mock.calls;
    const systemTurns = firstCall[0].messages.filter((m) => m.role === 'system').map((m) => m.content);
    expect(systemTurns.join('\n')).toMatch(/COMPLETE, RUNNABLE files/);
    expect(systemTurns.join('\n')).toContain('C++');
  });
});

describe('POST /api/chat — default chat mode is unaffected', () => {
  it('returns no code payload and keeps the default criteria', async () => {
    callAgentModel.mockClear();
    const res = await post({ message: 'what should I pick' });
    const events = await readEvents(res);
    const final = events.find((e) => e.type === 'result');

    expect(final.result.code).toBeUndefined();
    expect(final.result.criteria.map((c) => c.key)).toEqual([
      'relevance', 'structure', 'actionability', 'concision', 'calibratedConfidence', 'safety',
    ]);

    const systemTurns = callAgentModel.mock.calls[0][0].messages.filter((m) => m.role === 'system');
    expect(systemTurns).toHaveLength(1);
    expect(systemTurns[0].content).toMatch(/helpful, concise assistant/);
  });
});

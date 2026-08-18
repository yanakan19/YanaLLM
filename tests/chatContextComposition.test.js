// The one thing no single feature branch could test: what happens when SEVERAL
// of them are active on the SAME /api/chat request.
//
// Each branch spread its own `{ systemPrompt, extraContext }` into runCouncil,
// which is correct in isolation and silently lossy in combination — the last
// spread wins and the other features' context disappears with no error. These
// tests pin the composed behaviour so that regression cannot come back.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../server/council.js', () => ({ runCouncil: vi.fn() }));
vi.mock('../server/webRetrieval.js', async (importOriginal) => ({
  ...(await importOriginal()),
  gatherWebContext: vi.fn(),
}));

const { runCouncil } = await import('../server/council.js');
const { gatherWebContext } = await import('../server/webRetrieval.js');
const { app, uploadStore, resetRateLimiters } = await import('../server/index.js');

const originalEnv = { ...process.env };

beforeEach(() => {
  runCouncil.mockReset();
  gatherWebContext.mockReset();
  resetRateLimiters();
  process.env.FREELLMAPI_BASE_URL = 'http://router.test';
  process.env.FREELLMAPI_API_KEY = 'key';
  runCouncil.mockResolvedValue({
    ok: true,
    winner: { agentNumber: 1, rank: 1, content: 'the answer', criteriaScores: {}, totalScore: 1 },
    criteria: [],
    matrix: [],
    agentCount: 1,
    respondedCount: 1,
    failedCount: 0,
    failureCounts: {},
  });
  gatherWebContext.mockResolvedValue({
    ok: true,
    extraContext: 'WEB_SOURCE_BODY',
    systemPrompt: 'WEB_DIRECTIVE cite your sources',
    sources: [{ ok: true, title: 'Example', url: 'https://example.com/a', truncated: false }],
    failedSources: [],
    searchStatus: 'ok',
    notes: [],
  });
});

afterEach(() => {
  process.env = { ...originalEnv };
});

async function chat(body) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const events = text
      .split('\n\n')
      .map((c) => c.trim())
      .filter((c) => c.startsWith('data:'))
      .map((c) => JSON.parse(c.slice(5).trim()));
    return { status: res.status, events };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const stageUpload = (text) =>
  uploadStore.put({ name: 'notes.txt', kind: 'text', bytes: text.length, text, fence: 'text' }).id;

describe('/api/chat — several context sources at once', () => {
  it('code mode + attachments + web all reach the council', async () => {
    const id = stageUpload('ATTACHED_FILE_BODY');
    await chat({ message: 'build a parser', mode: 'code', language: 'python', uploadIds: [id], web: true });

    const call = runCouncil.mock.calls[0][0];
    // Every source's material is present — none overwrote another.
    expect(call.extraContext).toContain('ATTACHED_FILE_BODY');
    expect(call.extraContext).toContain('WEB_SOURCE_BODY');
    expect(call.systemPrompt).toContain('WEB_DIRECTIVE');
    // Code mode's own directive and scoring survive alongside them.
    expect(call.systemPrompt.toLowerCase()).toContain('python');
    expect(call.scoring).toEqual({ mode: 'code', language: 'python' });
  });

  it('orders the context sections code → attachments → web, regardless of build order', async () => {
    const id = stageUpload('ATTACHED_FILE_BODY');
    await chat({ message: 'q', mode: 'code', uploadIds: [id], web: true });

    const { extraContext } = runCouncil.mock.calls[0][0];
    expect(extraContext.indexOf('ATTACHED_FILE_BODY')).toBeLessThan(extraContext.indexOf('WEB_SOURCE_BODY'));
  });

  it('gives web a smaller text budget when it is sharing with attachments', async () => {
    await chat({ message: 'q', web: true });
    const soloBudget = gatherWebContext.mock.calls[0][0].contextMaxChars;

    gatherWebContext.mockClear();
    const id = stageUpload('x'.repeat(50_000));
    await chat({ message: 'q', uploadIds: [id], web: true });
    const sharedBudget = gatherWebContext.mock.calls[0][0].contextMaxChars;

    // One shared ceiling, split — not two independent per-feature caps that
    // happen to add up to double what either intended.
    expect(sharedBudget).toBeLessThan(soloBudget);
  });

  it('still sends nothing at all when no source is active', async () => {
    await chat({ message: 'plain question' });
    const call = runCouncil.mock.calls[0][0];
    expect(call.systemPrompt).toBeUndefined();
    expect(call.extraContext).toBeUndefined();
    expect(call.scoring).toBeUndefined();
  });

  it('emits every provenance event before the result, and code blocks ON the result', async () => {
    const id = stageUpload('ATTACHED_FILE_BODY');
    runCouncil.mockResolvedValue({
      ok: true,
      winner: { agentNumber: 1, rank: 1, content: 'here:\n```python\nprint(1)\n```', criteriaScores: {}, totalScore: 1 },
      criteria: [],
      matrix: [],
      agentCount: 1,
      respondedCount: 1,
      failedCount: 0,
      failureCounts: {},
    });
    const { events } = await chat({ message: 'q', mode: 'code', uploadIds: [id], web: true });

    const types = events.map((e) => e.type);
    const resultAt = types.indexOf('result');
    expect(types.indexOf('attachments')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('attachments')).toBeLessThan(resultAt);
    expect(types.indexOf('sources')).toBeLessThan(resultAt);
    // Structured output rides the result event, not one of its own.
    expect(types.filter((t) => t === 'code')).toHaveLength(0);
    expect(events[resultAt].result.code.blocks[0].language).toBe('python');
  });
});

// The /api/chat side of web access: when retrieval runs, what it is handed,
// what reaches runCouncil, and what the client sees on the SSE stream.
//
// Both webRetrieval and council are mocked here — the retrieval mechanics
// have their own suite in webRetrieval.test.js, and this file is about the
// wiring between them.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../server/council.js', () => ({ runCouncil: vi.fn() }));
vi.mock('../server/webRetrieval.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // extractUrls / resolveSearchProvider / WEB_ACCESS_ENABLED stay real:
    // the route's branching is exactly what is under test.
    gatherWebContext: vi.fn(),
  };
});

const { runCouncil } = await import('../server/council.js');
const { gatherWebContext } = await import('../server/webRetrieval.js');
const { app } = await import('../server/index.js');

const originalEnv = { ...process.env };

beforeEach(() => {
  runCouncil.mockReset();
  gatherWebContext.mockReset();
  process.env.FREELLMAPI_BASE_URL = 'http://router.test';
  process.env.FREELLMAPI_API_KEY = 'key';
  // The rate limiter is per-process and shared with the other suites, so
  // give this file plenty of headroom.
  runCouncil.mockResolvedValue({
    ok: true,
    winner: { agentNumber: 1, rank: 1, content: 'answer', criteriaScores: {}, totalScore: 1 },
    criteria: [],
    matrix: [],
    agentCount: 1,
    respondedCount: 1,
    failedCount: 0,
    failureCounts: {},
  });
});

afterEach(() => {
  process.env = { ...originalEnv };
});

const webResult = (overrides = {}) => ({
  ok: true,
  extraContext: 'WEB SOURCES …\n[Source 1] Example\nURL: https://example.com/a\nbody',
  systemPrompt: 'CITE YOUR SOURCES AS [Source N]',
  sources: [{ ok: true, title: 'Example', url: 'https://example.com/a', truncated: false }],
  failedSources: [],
  searchStatus: 'ok',
  notes: [],
  ...overrides,
});

/** Boots the app, posts to /api/chat, and parses the SSE stream. */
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
      .map((chunk) => chunk.trim())
      .filter((chunk) => chunk.startsWith('data:'))
      .map((chunk) => JSON.parse(chunk.slice(5).trim()));
    return { status: res.status, events };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('POST /api/chat — web access off', () => {
  it('does not retrieve anything by default', async () => {
    const { events } = await chat({ message: 'plain question' });
    expect(gatherWebContext).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'sources')).toBe(false);
    // No systemPrompt/extraContext means runCouncil keeps its own defaults.
    const call = runCouncil.mock.calls[0][0];
    expect(call.systemPrompt).toBeUndefined();
    expect(call.extraContext).toBeUndefined();
  });

  it('does not retrieve when web is explicitly false', async () => {
    await chat({ message: 'plain question', web: false });
    expect(gatherWebContext).not.toHaveBeenCalled();
  });
});

describe('POST /api/chat — web: true', () => {
  it('retrieves first, then passes the material to the council', async () => {
    gatherWebContext.mockResolvedValue(webResult());
    const { events } = await chat({ message: 'what happened today', web: true });

    expect(gatherWebContext).toHaveBeenCalledTimes(1);
    const gatherArgs = gatherWebContext.mock.calls[0][0];
    expect(gatherArgs.message).toBe('what happened today');
    expect(gatherArgs.explicitUrlsOnly).toBe(false);

    const council = runCouncil.mock.calls[0][0];
    expect(council.extraContext).toContain('[Source 1]');
    expect(council.systemPrompt).toContain('[Source N]');
    expect(council.question).toBe('what happened today');

    // Retrieval is a single pre-step: one gather, one council round.
    expect(runCouncil).toHaveBeenCalledTimes(1);
  });

  it('emits a sources event before the council result', async () => {
    gatherWebContext.mockResolvedValue(webResult());
    const { events } = await chat({ message: 'q', web: true });

    const sourcesAt = events.findIndex((e) => e.type === 'sources');
    const resultAt = events.findIndex((e) => e.type === 'result');
    expect(sourcesAt).toBeGreaterThanOrEqual(0);
    expect(sourcesAt).toBeLessThan(resultAt);
    expect(events[sourcesAt].sources[0].url).toBe('https://example.com/a');
    expect(events[sourcesAt].ok).toBe(true);
  });

  it('streams retrieval status lines in the existing splash style', async () => {
    gatherWebContext.mockImplementation(async ({ onStatus }) => {
      onStatus('Searching the web…');
      onStatus('Reading example.com…');
      return webResult();
    });

    const { events } = await chat({ message: 'q', web: true });
    const statuses = events.filter((e) => e.type === 'status').map((e) => e.message);
    // Same `{ type: 'status', message }` shape the council already streams,
    // so the UI's existing splash handler renders them with no special case.
    expect(statuses).toEqual(['Searching the web…', 'Reading example.com…']);
    // …and they land before the council starts (runCouncil is mocked here,
    // so its own splash lines are absent — see council.test.js for those).
    const firstStatus = events.findIndex((e) => e.type === 'status');
    expect(firstStatus).toBeLessThan(events.findIndex((e) => e.type === 'sources'));
  });

  it('runs an ordinary council round when retrieval comes back empty', async () => {
    gatherWebContext.mockResolvedValue({
      ok: false,
      extraContext: null,
      systemPrompt: null,
      sources: [],
      failedSources: [{ ok: false, url: 'https://x.test', errorCode: 'timeout', reason: 'slow' }],
      searchStatus: 'unavailable',
      notes: ['search: unavailable'],
    });

    const { events } = await chat({ message: 'q', web: true });
    const sources = events.find((e) => e.type === 'sources');
    expect(sources.ok).toBe(false);
    expect(sources.searchStatus).toBe('unavailable');

    const council = runCouncil.mock.calls[0][0];
    expect(council.extraContext).toBeUndefined();
    expect(council.systemPrompt).toBeUndefined();
    // The question is still answered, just without the web.
    expect(events.at(-1).type).toBe('result');
  });

  it('reports a truncated context block to the client', async () => {
    gatherWebContext.mockResolvedValue(webResult({ truncated: true }));
    const { events } = await chat({ message: 'q', web: true });
    expect(events.find((e) => e.type === 'sources').truncated).toBe(true);
  });
});

describe('POST /api/chat — URLs typed into the message', () => {
  it('reads a pasted link without being asked, and without spending a search', async () => {
    gatherWebContext.mockResolvedValue(webResult({ searchStatus: 'skipped' }));
    await chat({ message: 'summarise https://example.com/a for me' });

    expect(gatherWebContext).toHaveBeenCalledTimes(1);
    expect(gatherWebContext.mock.calls[0][0].explicitUrlsOnly).toBe(true);
  });

  it('allows search alongside the pasted link when web is also on', async () => {
    gatherWebContext.mockResolvedValue(webResult());
    await chat({ message: 'compare https://example.com/a with the news', web: true });
    expect(gatherWebContext.mock.calls[0][0].explicitUrlsOnly).toBe(false);
  });

  it('is not triggered by a bare domain or a non-http scheme', async () => {
    await chat({ message: 'what about www.example.com or file:///etc/passwd' });
    expect(gatherWebContext).not.toHaveBeenCalled();
  });
});

describe('POST /api/chat — validation of the web flag', () => {
  it('rejects a non-boolean web flag before any retrieval happens', async () => {
    const { status } = await chat({ message: 'q', web: 'yes' });
    expect(status).toBe(400);
    expect(gatherWebContext).not.toHaveBeenCalled();
  });
});

describe('GET /api/config', () => {
  it('tells the UI whether web access is on and which provider backs it', async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const body = await (await fetch(`http://127.0.0.1:${server.address().port}/api/config`)).json();
      expect(body.webEnabled).toBe(true);
      // No SEARCH_API_KEY in the test env, so the keyless default is reported.
      expect(body.webSearchProvider).toBe('duckduckgo');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

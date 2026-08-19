// HTTP-level cover for notes mode: the real express app, the router client
// mocked, so a full request produces a real SSE stream. Also covers the thing
// notes mode exists for — generating notes FROM an uploaded document, a
// workspace and fetched web pages, all of which already feed extraContext.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../server/freellmapiClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  callAgentModel: vi.fn(),
  probeRouter: vi.fn(async () => ({ reachable: true, checkedAt: Date.now(), latencyMs: 1 })),
}));
vi.mock('../server/webRetrieval.js', async (importOriginal) => ({
  ...(await importOriginal()),
  gatherWebContext: vi.fn(),
}));

const { callAgentModel } = await import('../server/freellmapiClient.js');
const { gatherWebContext } = await import('../server/webRetrieval.js');
const { app, uploadStore, resetRateLimiters } = await import('../server/index.js');
const { registry } = await import('../server/workspace/registry.js');
const { buildIndex } = await import('../server/workspace/indexer.js');

const NOTES_ANSWER = [
  '# ES386 Week 6: Modal Analysis',
  '',
  '## 1. Equation of motion',
  'A lumped undamped system with n degrees of freedom obeys',
  '$$M\\ddot{x} + Kx = 0$$',
  'M: mass matrix (kg)',
  'K: stiffness matrix (N/m)',
  '',
  '## Key Summary',
  'Eigenvalues give the natural frequencies.',
  '',
  '## Worked Examples Q&A',
  'Question. Verify the natural frequencies.',
  'Step 1: form the matrix A.',
  'Result. Verified.',
  '',
  '## Revision Questions and Answers',
  'Question 1. What is a normal mode?',
  'A natural frequency together with its mode shape.',
].join('\n');

const originalEnv = { ...process.env };

beforeEach(() => {
  callAgentModel.mockReset();
  gatherWebContext.mockReset();
  resetRateLimiters();
  process.env.FREELLMAPI_BASE_URL = 'http://router.test';
  process.env.FREELLMAPI_API_KEY = 'key';
  callAgentModel.mockImplementation(async ({ model }) => ({ ok: true, model, content: NOTES_ANSWER }));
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
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream')) {
      return { status: res.status, body: await res.json().catch(() => ({})), events: [] };
    }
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

const resultOf = (events) => events.find((e) => e.type === 'result')?.result;
/** Every system message the first agent was sent, joined. */
const systemTextOfFirstCall = () =>
  callAgentModel.mock.calls[0][0].messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');

describe('POST /api/chat — notes mode validation', () => {
  it('rejects an unknown notes format with 400 and the allowlist', async () => {
    const { status, body } = await chat({ message: 'notes', mode: 'notes', notesFormat: 'pdf' });
    expect(status).toBe(400);
    expect(body.error).toBe('unsupported_notes_format');
    expect(body.supportedNotesFormats).toContain('latex');
  });
});

describe('POST /api/chat — notes mode happy path', () => {
  it('streams a result carrying the parsed notes document', async () => {
    const { status, events } = await chat({ message: 'make notes', mode: 'notes', notesSubject: 'ES386' });
    expect(status).toBe(200);
    const result = resultOf(events);
    expect(result.ok).toBe(true);
    expect(result.notes.mode).toBe('notes');
    expect(result.notes.format).toBe('markdown');
    expect(result.notes.subject).toBe('ES386');
    expect(result.notes.compiled).toBe(false);
    expect(result.notes.sections.every((s) => s.present)).toBe(true);
    expect(result.notes.files.map((f) => f.name.split('.').pop())).toEqual(['md', 'tex']);
    expect(result.notes.files[1].content).toContain('\\usepackage{uninotes}');
  });

  it('the notes document rides on `result`, not on an SSE event of its own', async () => {
    const { events } = await chat({ message: 'make notes', mode: 'notes' });
    expect(events.some((e) => e.type === 'notes')).toBe(false);
    expect(resultOf(events).notes).toBeTruthy();
  });

  it('swaps in the notes criteria', async () => {
    const { events } = await chat({ message: 'make notes', mode: 'notes' });
    const keys = resultOf(events).criteria.map((c) => c.key);
    expect(keys).toEqual(['structure', 'coverage', 'faithfulness', 'notation', 'concision', 'proseDiscipline']);
  });

  it('leaves an ordinary chat request completely untouched', async () => {
    const { events } = await chat({ message: 'hello' });
    const result = resultOf(events);
    expect(result.notes).toBeUndefined();
    expect(result.criteria.map((c) => c.key)).toContain('calibratedConfidence');
  });

  it('sends the notes directive to every agent, and the latex directive when asked', async () => {
    await chat({ message: 'make notes', mode: 'notes', notesFormat: 'latex', notesSubject: 'ES386 Week 6' });
    const system = systemTextOfFirstCall();
    expect(system).toContain('Key Summary');
    expect(system).toContain('Revision Questions and Answers');
    expect(system).toContain('NO DASHES OR HYPHENS IN PROSE');
    expect(system).toContain('uninotes');
    expect(system).toContain('ES386 Week 6');
  });
});

describe('POST /api/chat — notes composed with the existing context sources', () => {
  it('generates notes FROM an uploaded document, a workspace and fetched pages at once', async () => {
    gatherWebContext.mockResolvedValue({
      ok: true,
      extraContext: 'WEB_PAGE_BODY about mode shapes',
      systemPrompt: 'WEB_DIRECTIVE cite your sources',
      sources: [{ ok: true, title: 'Example', url: 'https://example.com/a', truncated: false }],
      failedSources: [],
      searchStatus: 'ok',
      notes: [],
    });
    const uploadId = uploadStore.put({
      name: 'lecture.pdf',
      kind: 'pdf',
      bytes: 40,
      text: 'ATTACHED_LECTURE_BODY: the eigenvalue problem gives the natural frequencies.',
      fence: 'text',
    }).id;
    const workspaceId = registry.set(
      'workspace',
      {
        kind: 'workspace',
        name: 'ws',
        index: buildIndex(
          [
            {
              path: 'modes.md',
              bytes: 40,
              language: 'markdown',
              lines: 1,
              content: 'WORKSPACE_FILE_BODY mode shapes and modal analysis',
            },
          ],
          { chunkLines: 20 },
        ),
      },
      { bytes: 100 },
    );

    const { events } = await chat({
      message: 'make notes on modal analysis',
      mode: 'notes',
      uploadIds: [uploadId],
      workspaceId,
      web: true,
    });

    const system = systemTextOfFirstCall();
    // The notes directive AND every piece of source material reached the prompt.
    expect(system).toContain('Key Summary');
    expect(system).toContain('ATTACHED_LECTURE_BODY');
    expect(system).toContain('WORKSPACE_FILE_BODY');
    expect(system).toContain('WEB_PAGE_BODY');
    // The notes directive is ordered ahead of the material it shapes.
    expect(system.indexOf('NO DASHES OR HYPHENS IN PROSE')).toBeLessThan(system.indexOf('ATTACHED_LECTURE_BODY'));

    // And the provenance events still arrive before the answer.
    const types = events.map((e) => e.type);
    expect(types).toContain('attachments');
    expect(types).toContain('workspace');
    expect(types).toContain('sources');
    expect(resultOf(events).notes.sections.every((s) => s.present)).toBe(true);
    registry.delete(workspaceId);
  });

  it('scores against the supplied source material, not the notes directive', async () => {
    const uploadId = uploadStore.put({
      name: 'lecture.txt',
      kind: 'text',
      bytes: 20,
      text: 'eigenvalue eigenvector natural frequencies mode shapes stiffness matrix',
      fence: 'text',
    }).id;
    const { events } = await chat({ message: 'make notes', mode: 'notes', uploadIds: [uploadId] });
    const coverage = resultOf(events).criteria.find((c) => c.key === 'coverage');
    expect(coverage.describe).toMatch(/source material/);
    expect(coverage.describe).not.toMatch(/No source material/);
  });
});

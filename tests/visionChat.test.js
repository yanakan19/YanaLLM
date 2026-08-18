// End-to-end vision behaviour of POST /api/chat against a mocked router:
// which panel members an image is routed to, and what the user sees when none
// of them can see.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:http';

const { app, loadAgentModels } = await import('../server/index.js');
const { resetVisionCapabilityCache } = await import('../server/vision.js');

// Captured before stubbing: the tests stub globalThis.fetch to intercept the
// app's OUTBOUND router calls, so their own inbound requests must use the real
// implementation.
const realFetch = globalThis.fetch;

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

async function withServer(fn) {
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(async (body) => {
      const res = await realFetch(`http://127.0.0.1:${port}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, text, json: () => JSON.parse(text) };
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** Parses an SSE response body into the events it carried. */
function sseEvents(text) {
  return text
    .split('\n\n')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith('data:'))
    .map((chunk) => JSON.parse(chunk.slice(5).trim()));
}

const CATALOG = {
  object: 'list',
  data: [
    // Deliberately the shape the router actually ships today: no vision field
    // anywhere, so capability has to be inferred from the ids.
    { id: 'gemini-2.5-flash', object: 'model', owned_by: 'google', context_window: 1_000_000, available: true },
    { id: 'llama-3.3-70b', object: 'model', owned_by: 'groq', context_window: 128_000, available: true },
    { id: 'mistral-large-latest', object: 'model', owned_by: 'mistral', context_window: 128_000, available: true },
  ],
};

function jsonRes(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

/** Routes the catalog listing and chat completions to canned responses. */
function mockRouter({ catalog = CATALOG } = {}) {
  globalThis.fetch.mockImplementation(async (url, init) => {
    if (String(url).endsWith('/v1/models')) return jsonRes(catalog);
    const body = JSON.parse(init.body);
    return jsonRes({ choices: [{ message: { content: `answer from ${body.model} about the image` } }] });
  });
}

const originalEnv = { ...process.env };

beforeEach(() => {
  resetVisionCapabilityCache();
  vi.stubGlobal('fetch', vi.fn());
  process.env.FREELLMAPI_BASE_URL = 'http://router.test';
  process.env.FREELLMAPI_API_KEY = 'key';
  delete process.env.VISION_MODELS;
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...originalEnv };
  resetVisionCapabilityCache();
});

describe('POST /api/chat with images — routing', () => {
  it('sends the image only to the vision-capable panel members', async () => {
    mockRouter();

    const { status, text } = await withServer((post) => post({ message: 'what is this?', images: [PNG] }));
    expect(status).toBe(200);

    const chatCalls = globalThis.fetch.mock.calls.filter(([url]) => String(url).endsWith('/v1/chat/completions'));
    const models = chatCalls.map(([, init]) => JSON.parse(init.body).model);
    expect(models).toEqual(['gemini-2.5-flash']);

    // The panel really did shrink — agents.json carries three models.
    expect((await loadAgentModels()).length).toBe(3);

    const events = sseEvents(text);
    const result = events.find((e) => e.type === 'result');
    expect(result.result.ok).toBe(true);
    expect(result.result.agentCount).toBe(1);
    expect(result.result.respondedCount).toBe(1);
  });

  it('forwards the image as OpenAI multimodal content parts', async () => {
    mockRouter();
    await withServer((post) => post({ message: 'what is this?', images: [PNG] }));

    const [, init] = globalThis.fetch.mock.calls.find(([url]) => String(url).endsWith('/v1/chat/completions'));
    const { messages } = JSON.parse(init.body);
    expect(messages.at(-1)).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'what is this?' },
        { type: 'image_url', image_url: { url: PNG } },
      ],
    });
    // The system turn is untouched — only the user turn goes multimodal.
    expect(typeof messages[0].content).toBe('string');
  });

  it('announces the narrowed panel with a vision event before the agents report', async () => {
    mockRouter();
    const { text } = await withServer((post) => post({ message: 'q', images: [PNG] }));

    const events = sseEvents(text);
    const visionIdx = events.findIndex((e) => e.type === 'vision');
    const firstAgentIdx = events.findIndex((e) => e.type === 'agent');
    expect(visionIdx).toBeGreaterThanOrEqual(0);
    expect(visionIdx).toBeLessThan(firstAgentIdx);
    expect(events[visionIdx]).toMatchObject({
      imageCount: 1,
      visionAgentCount: 1,
      totalAgentCount: 3,
      basis: 'inference',
    });
  });

  it('leaves a text-only request on the full panel, with plain string content', async () => {
    mockRouter();
    await withServer((post) => post({ message: 'no image here' }));

    const chatCalls = globalThis.fetch.mock.calls.filter(([url]) => String(url).endsWith('/v1/chat/completions'));
    expect(chatCalls).toHaveLength(3);
    expect(typeof JSON.parse(chatCalls[0][1].body).messages.at(-1).content).toBe('string');
    // No catalog listing at all — capability is only resolved when it matters.
    expect(globalThis.fetch.mock.calls.some(([url]) => String(url).endsWith('/v1/models'))).toBe(false);
  });

  it('accepts an image with no text as a question in its own right', async () => {
    mockRouter();
    const { status, text } = await withServer((post) => post({ message: '', images: [PNG] }));
    expect(status).toBe(200);

    const [, init] = globalThis.fetch.mock.calls.find(([url]) => String(url).endsWith('/v1/chat/completions'));
    const content = JSON.parse(init.body).messages.at(-1).content;
    expect(content[0]).toEqual({ type: 'text', text: 'Describe this image.' });
    expect(sseEvents(text).find((e) => e.type === 'result').result.ok).toBe(true);
  });
});

describe('POST /api/chat with images — no vision models', () => {
  it('fails with a clear 422 instead of sending images to text-only models', async () => {
    // No panel member is on the operator's vision list, so nothing can see.
    process.env.VISION_MODELS = 'some-other-model';
    mockRouter();

    const { status, json } = await withServer((post) => post({ message: 'what is this?', images: [PNG] }));

    expect(status).toBe(422);
    const body = json();
    expect(body.error).toBe('no_vision_models');
    expect(body.message).toMatch(/can accept images/);
    expect(body.message).toMatch(/VISION_MODELS/);
    expect(body.agentCount).toBe(3);

    // The decisive part: not one image reached a model.
    expect(globalThis.fetch.mock.calls.some(([url]) => String(url).endsWith('/v1/chat/completions'))).toBe(false);
  });

  it('is a plain JSON error, not a half-open SSE stream', async () => {
    process.env.VISION_MODELS = 'some-other-model';
    mockRouter();

    const { text } = await withServer((post) => post({ message: 'q', images: [PNG] }));
    expect(text.startsWith('data:')).toBe(false);
    expect(() => JSON.parse(text)).not.toThrow();
  });
});

describe('POST /api/chat with images — size caps', () => {
  const oversized = `data:image/png;base64,${'A'.repeat(2_000_000)}`;

  it('rejects an oversized image before contacting the router', async () => {
    mockRouter();
    const { status, json } = await withServer((post) => post({ message: 'q', images: [oversized] }));

    expect(status).toBe(413);
    expect(json().error).toBe('image_too_large');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('rejects a remote image URL — the server fetches nothing on a user’s say-so', async () => {
    mockRouter();
    const { status, json } = await withServer((post) =>
      post({ message: 'q', images: ['https://example.com/cat.png'] }),
    );

    expect(status).toBe(400);
    expect(json().error).toBe('invalid_image');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('GET /api/config', () => {
  it('publishes the image caps so the browser enforces the same numbers', async () => {
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const body = await (await realFetch(`http://127.0.0.1:${port}/api/config`)).json();
      expect(body.vision.maxImageEdge).toBeGreaterThan(0);
      expect(body.vision.maxImageBytes).toBeGreaterThan(0);
      expect(body.vision.maxTotalImageBytes).toBeGreaterThanOrEqual(body.vision.maxImageBytes);
      expect(body.vision.maxImages).toBeGreaterThan(0);
      expect(body.vision.acceptedTypes).toContain('image/png');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// Boots the real express app on an ephemeral port and drives POST /api/image
// over HTTP, with globalThis.fetch stubbed to stand in for the FreeLLMAPI
// router — same mock-router pattern as tests/health.test.js. No live router,
// no new dependency, no supertest.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:http';

// The limiter and the caps are built once at module load from these, so they
// must be set before the import. A max of 2 keeps the rate-limit test to three
// requests, and a 50ms deadline makes the timeout path testable in real time.
process.env.IMAGE_RATE_LIMIT_MAX = '2';
process.env.IMAGE_RATE_LIMIT_WINDOW_MS = '60000';
process.env.MAX_IMAGE_PROMPT_CHARS = '200';
process.env.IMAGE_TIMEOUT_SECONDS = '0.05';

const { app, validateImageRequest, resetRateLimiters } = await import('../server/index.js');

// Captured before stubbing: the test's own inbound requests must go through
// the untouched implementation, only the app's outbound router call is faked.
const realFetch = globalThis.fetch;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
const PNG_B64 = PNG.toString('base64');

async function withServer(fn) {
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(async (body, raw = false) => {
      const res = await realFetch(`http://127.0.0.1:${port}/api/image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: raw ? body : JSON.stringify(body),
      });
      return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})) };
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function routerResponse(body, { status = 200, headers = {} } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function binaryResponse(buf) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
}

const originalEnv = { ...process.env };

beforeEach(() => {
  resetRateLimiters();
  vi.stubGlobal('fetch', vi.fn());
  process.env.FREELLMAPI_BASE_URL = 'http://router.test';
  process.env.FREELLMAPI_API_KEY = 'key';
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...originalEnv };
});

describe('validateImageRequest', () => {
  it('accepts and trims a usable prompt', () => {
    expect(validateImageRequest({ prompt: '  a red fox  ' })).toEqual({ prompt: 'a red fox' });
  });

  it.each([
    [null, 'invalid_body', 400],
    ['a string', 'invalid_body', 400],
    [['a'], 'invalid_body', 400],
    [{}, 'invalid_prompt', 400],
    [{ prompt: 42 }, 'invalid_prompt', 400],
    [{ prompt: '   ' }, 'empty_prompt', 400],
  ])('rejects %j as %s', (body, error, status) => {
    expect(validateImageRequest(body).error).toMatchObject({ status, body: { error } });
  });

  it('caps the prompt length and says by how much it overran', () => {
    const { error } = validateImageRequest({ prompt: 'x'.repeat(500) });
    expect(error.status).toBe(413);
    expect(error.body.error).toBe('prompt_too_long');
    expect(error.body.message).toMatch(/200 characters or fewer \(got 500\)/);
  });

  it('ignores extra fields rather than failing on them', () => {
    expect(validateImageRequest({ prompt: 'fox', size: '4096x4096', n: 99 })).toEqual({ prompt: 'fox' });
  });
});

describe('POST /api/image — validation over HTTP', () => {
  it('rejects malformed JSON with 400 invalid_json', async () => {
    const { status, body } = await withServer((post) => post('{not json', true));
    expect(status).toBe(400);
    expect(body.error).toBe('invalid_json');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('rejects a missing prompt without spending a router call', async () => {
    const { status, body } = await withServer((post) => post({}));
    expect(status).toBe(400);
    expect(body.error).toBe('invalid_prompt');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('rejects an over-long prompt with 413', async () => {
    const { status, body } = await withServer((post) => post({ prompt: 'x'.repeat(5000) }));
    expect(status).toBe(413);
    expect(body.error).toBe('prompt_too_long');
  });

  it('returns 503 not_configured when the router env vars are missing', async () => {
    delete process.env.FREELLMAPI_BASE_URL;
    delete process.env.FREELLMAPI_API_KEY;

    const { status, body } = await withServer((post) => post({ prompt: 'a fox' }));

    expect(status).toBe(503);
    expect(body.error).toBe('not_configured');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('POST /api/image — b64_json response shape', () => {
  it('returns the image to the client as a data URL', async () => {
    globalThis.fetch.mockResolvedValue(routerResponse({ data: [{ b64_json: PNG_B64 }] }));

    const { status, body } = await withServer((post) => post({ prompt: 'a red fox' }));

    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.dataUrl).toBe(`data:image/png;base64,${PNG_B64}`);
    expect(body.mimeType).toBe('image/png');
    expect(body.bytes).toBe(PNG.length);
  });

  it('makes exactly one routed request — there is no council fan-out for images', async () => {
    globalThis.fetch.mockResolvedValue(routerResponse({ data: [{ b64_json: PNG_B64 }] }));

    await withServer((post) => post({ prompt: 'a red fox' }));

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(url).toBe('http://router.test/v1/images/generations');
    expect(init.headers.Authorization).toBe('Bearer key');
    expect(JSON.parse(init.body).prompt).toBe('a red fox');
  });

  it('sends the trimmed prompt, not the raw one', async () => {
    globalThis.fetch.mockResolvedValue(routerResponse({ data: [{ b64_json: PNG_B64 }] }));
    await withServer((post) => post({ prompt: '   a red fox\n' }));
    expect(JSON.parse(globalThis.fetch.mock.calls[0][1].body).prompt).toBe('a red fox');
  });
});

describe('POST /api/image — url response shape', () => {
  it('inlines a hosted url as a data URL before answering the browser', async () => {
    globalThis.fetch
      .mockResolvedValueOnce(routerResponse({ data: [{ url: 'https://cdn.test/fox.png' }] }))
      .mockResolvedValueOnce(binaryResponse(PNG));

    const { status, body } = await withServer((post) => post({ prompt: 'a red fox' }));

    expect(status).toBe(200);
    expect(body.dataUrl).toBe(`data:image/png;base64,${PNG_B64}`);
    // The client never sees the provider's CDN URL.
    expect(JSON.stringify(body)).not.toMatch(/cdn\.test/);
  });
});

describe('POST /api/image — error surface', () => {
  it('maps a router with no media provider to a 503 the operator can act on', async () => {
    globalThis.fetch.mockResolvedValue(
      routerResponse('{"error":"no provider available for image generation"}', { status: 503 }),
    );

    const { status, body } = await withServer((post) => post({ prompt: 'a red fox' }));

    expect(status).toBe(503);
    expect(body.error).toBe('no_image_model');
    expect(body.message).toMatch(/media-capable provider key/i);
    expect(body.errorCode).toBe('no_image_model');
  });

  it('maps a 404 from the images endpoint to the same no_image_model answer', async () => {
    globalThis.fetch.mockResolvedValue(routerResponse('Not Found', { status: 404 }));
    const { status, body } = await withServer((post) => post({ prompt: 'a red fox' }));
    expect(status).toBe(503);
    expect(body.error).toBe('no_image_model');
  });

  it('maps a timeout to 504 image_timeout', async () => {
    // Deadline is IMAGE_TIMEOUT_SECONDS=0.05 from the top of this file; the
    // stub never resolves, so the abort is what ends the request.
    globalThis.fetch.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        }),
    );

    const { status, body } = await withServer((post) => post({ prompt: 'a red fox' }));

    expect(status).toBe(504);
    expect(body.error).toBe('image_timeout');
    expect(body.message).toMatch(/too long/i);
  });

  it('never forwards the router’s own error text to the client', async () => {
    globalThis.fetch.mockResolvedValue(
      routerResponse('provider blew up: freellmapi-LEAKED123 at https://internal.router.test/v1', { status: 500 }),
    );

    const { status, body } = await withServer((post) => post({ prompt: 'a red fox' }));

    expect(status).toBe(502);
    expect(body.error).toBe('image_upstream_error');
    const serialised = JSON.stringify(body);
    expect(serialised).not.toMatch(/LEAKED123/);
    expect(serialised).not.toMatch(/internal\.router\.test/);
    expect(serialised).not.toMatch(/blew up/);
  });

  it('maps upstream quota exhaustion to 429 image_quota_exhausted', async () => {
    globalThis.fetch.mockResolvedValue(routerResponse('{"error":"quota"}', { status: 429 }));
    const { status, body } = await withServer((post) => post({ prompt: 'a red fox' }));
    expect(status).toBe(429);
    expect(body.error).toBe('image_quota_exhausted');
  });

  it('maps a rejected prompt to 400 image_rejected', async () => {
    globalThis.fetch.mockResolvedValue(routerResponse('{"error":"content policy"}', { status: 400 }));
    const { status, body } = await withServer((post) => post({ prompt: 'a red fox' }));
    expect(status).toBe(400);
    expect(body.error).toBe('image_rejected');
  });

  it('maps an unusable 200 to 502 image_failed rather than a 500', async () => {
    globalThis.fetch.mockResolvedValue(routerResponse({ data: [] }));
    const { status, body } = await withServer((post) => post({ prompt: 'a red fox' }));
    expect(status).toBe(502);
    expect(body.error).toBe('image_failed');
  });
});

describe('POST /api/image — rate limiting', () => {
  it('allows up to IMAGE_RATE_LIMIT_MAX per window, then 429s with Retry-After', async () => {
    globalThis.fetch.mockResolvedValue(routerResponse({ data: [{ b64_json: PNG_B64 }] }));

    const results = await withServer(async (post) => [
      await post({ prompt: 'one' }),
      await post({ prompt: 'two' }),
      await post({ prompt: 'three' }),
    ]);

    expect(results[0].status).toBe(200);
    expect(results[1].status).toBe(200);
    expect(results[2].status).toBe(429);
    expect(results[2].body.error).toBe('rate_limited');
    expect(Number(results[2].headers.get('Retry-After'))).toBeGreaterThan(0);
    // The limit is tighter than chat's on purpose: image models are the
    // scarcest quota on the router.
    expect(results[0].headers.get('X-RateLimit-Limit')).toBe('2');
    expect(results[0].headers.get('X-RateLimit-Remaining')).toBe('1');
    // The blocked request must not have reached the router.
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('draws on its own bucket, so exhausting images leaves the chat allowance intact', async () => {
    globalThis.fetch.mockResolvedValue(routerResponse({ data: [{ b64_json: PNG_B64 }] }));

    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      // Spend the image bucket right down to its 429.
      for (const prompt of ['one', 'two', 'three']) {
        await realFetch(`${base}/api/image`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt }),
        });
      }

      // The chat limiter is untouched. Unsetting the router env short-circuits
      // the handler at not_configured, but only *after* it has stamped its own
      // rate-limit headers — which is exactly what we want to read.
      delete process.env.FREELLMAPI_BASE_URL;
      const res = await realFetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'still fine' }),
      });

      expect(res.status).not.toBe(429);
      expect(res.headers.get('X-RateLimit-Limit')).toBe('10');
      expect(res.headers.get('X-RateLimit-Remaining')).toBe('9');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

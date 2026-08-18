import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  generateImage,
  describeImageFailure,
  classifyImageHttpStatus,
  sanitizeUpstreamMessage,
  sniffImageMime,
  ImageErrorCodes,
} from '../server/imageClient.js';
import { ErrorCodes } from '../server/freellmapiClient.js';

const args = { baseUrl: 'http://router.test/', apiKey: 'key', prompt: 'a red fox', model: 'auto' };

// Smallest thing that is unambiguously a PNG by magic bytes: the 8-byte
// signature is all sniffImageMime looks at, so a stub image needs nothing more.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
const PNG_B64 = PNG.toString('base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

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

function binaryResponse(buf, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    text: async () => buf.toString('binary'),
  };
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sniffImageMime', () => {
  it.each([
    ['png', PNG, 'image/png'],
    ['jpeg', JPEG, 'image/jpeg'],
    ['gif', Buffer.from('GIF89a-----'), 'image/gif'],
    ['webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]), 'image/webp'],
  ])('identifies %s by magic bytes', (_name, buf, mime) => {
    expect(sniffImageMime(buf)).toBe(mime);
  });

  it('refuses anything that is not a recognised raster image', () => {
    // An HTML error page or an SVG must never end up inside an <img src="data:…">.
    expect(sniffImageMime(Buffer.from('<html>oops</html>'))).toBeNull();
    expect(sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" />'))).toBeNull();
    // RIFF without the WEBP fourcc is some other RIFF container, not an image.
    expect(sniffImageMime(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('AVI ')]))).toBeNull();
  });

  it('handles short or missing buffers without throwing', () => {
    expect(sniffImageMime(Buffer.from([0x89]))).toBeNull();
    expect(sniffImageMime(null)).toBeNull();
  });
});

describe('sanitizeUpstreamMessage', () => {
  it('strips keys, bearer tokens and URLs out of upstream text', () => {
    const dirty = 'failed for freellmapi-abc123XYZ using Bearer sk-secret-value at https://internal.router.test/v1/images';
    const clean = sanitizeUpstreamMessage(dirty);
    expect(clean).not.toMatch(/abc123XYZ/);
    expect(clean).not.toMatch(/sk-secret-value/);
    expect(clean).not.toMatch(/internal\.router\.test/);
    expect(clean).toContain('[redacted-key]');
    expect(clean).toContain('[url]');
  });

  it('truncates so a stack trace cannot become the log line', () => {
    expect(sanitizeUpstreamMessage('x'.repeat(5000)).length).toBe(200);
  });
});

describe('classifyImageHttpStatus', () => {
  it('reads 404/501 on our own endpoint as "nothing to route to"', () => {
    // The URL is ours, so a 404 here is never a typo — it means the router
    // has no media-capable provider it can hand this request to.
    expect(classifyImageHttpStatus(404, '')).toBe(ImageErrorCodes.NO_IMAGE_MODEL);
    expect(classifyImageHttpStatus(501, '')).toBe(ImageErrorCodes.NO_IMAGE_MODEL);
  });

  it.each([
    ['no image provider configured', 400],
    ['{"error":"No available models for image generation"}', 400],
    ['image generation is not supported by any configured provider', 503],
    ['no media keys', 503],
  ])('upgrades %s to no_image_model', (body, status) => {
    expect(classifyImageHttpStatus(status, body)).toBe(ImageErrorCodes.NO_IMAGE_MODEL);
  });

  it('leaves ordinary failures on the shared chat taxonomy', () => {
    expect(classifyImageHttpStatus(401, 'nope')).toBe(ErrorCodes.AUTH_FAILURE);
    expect(classifyImageHttpStatus(429, 'slow down')).toBe(ErrorCodes.RATE_LIMITED);
    expect(classifyImageHttpStatus(500, 'boom')).toBe(ErrorCodes.UPSTREAM_ERROR);
    expect(classifyImageHttpStatus(400, 'prompt rejected')).toBe(ErrorCodes.BAD_REQUEST);
  });
});

describe('generateImage — request shape', () => {
  it('posts a single request to /v1/images/generations with the Authorization header', async () => {
    fetch.mockResolvedValue(routerResponse({ data: [{ b64_json: PNG_B64 }] }));

    await generateImage(args);

    // Exactly one call: no council fan-out on this path, by design.
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('http://router.test/v1/images/generations');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer key');
    expect(JSON.parse(init.body)).toMatchObject({ model: 'auto', prompt: 'a red fox', n: 1 });
  });

  it('omits size unless one is configured, since providers disagree on valid values', async () => {
    fetch.mockResolvedValue(routerResponse({ data: [{ b64_json: PNG_B64 }] }));

    await generateImage(args);
    expect(JSON.parse(fetch.mock.calls[0][1].body).size).toBeUndefined();

    await generateImage({ ...args, size: '512x512' });
    expect(JSON.parse(fetch.mock.calls[1][1].body).size).toBe('512x512');
  });
});

describe('generateImage — b64_json response shape', () => {
  it('returns a data URL with the sniffed mime type and decoded byte count', async () => {
    fetch.mockResolvedValue(routerResponse({ data: [{ b64_json: PNG_B64 }] }));

    const r = await generateImage(args);

    expect(r.ok).toBe(true);
    expect(r.mimeType).toBe('image/png');
    expect(r.dataUrl).toBe(`data:image/png;base64,${PNG_B64}`);
    expect(r.bytes).toBe(PNG.length);
    expect(typeof r.latencyMs).toBe('number');
  });

  it('accepts the bare { b64_json } envelope some routers use', async () => {
    fetch.mockResolvedValue(routerResponse({ b64_json: PNG_B64 }));
    expect((await generateImage(args)).mimeType).toBe('image/png');
  });

  it('accepts an { images: [...] } envelope', async () => {
    fetch.mockResolvedValue(routerResponse({ images: [{ b64_json: PNG_B64 }] }));
    expect((await generateImage(args)).ok).toBe(true);
  });

  it('reports the routing header when the router supplies one', async () => {
    fetch.mockResolvedValue(
      routerResponse({ data: [{ b64_json: PNG_B64 }] }, { headers: { 'x-routed-via': 'together/flux' } }),
    );
    expect((await generateImage(args)).routedVia).toBe('together/flux');
  });
});

describe('generateImage — url response shape', () => {
  it('fetches a hosted url and inlines it as a data URL', async () => {
    fetch
      .mockResolvedValueOnce(routerResponse({ data: [{ url: 'https://cdn.test/img.png' }] }))
      .mockResolvedValueOnce(binaryResponse(PNG));

    const r = await generateImage(args);

    expect(r.ok).toBe(true);
    expect(r.dataUrl).toBe(`data:image/png;base64,${PNG_B64}`);
    expect(r.mimeType).toBe('image/png');
    expect(fetch.mock.calls[1][0]).toBe('https://cdn.test/img.png');
  });

  it('passes a data: url straight through without a second request', async () => {
    fetch.mockResolvedValue(routerResponse({ data: [{ url: `data:image/png;base64,${PNG_B64}` }] }));

    const r = await generateImage(args);

    expect(r.ok).toBe(true);
    expect(r.dataUrl).toBe(`data:image/png;base64,${PNG_B64}`);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('prefers b64_json when the router sends both', async () => {
    fetch.mockResolvedValue(routerResponse({ data: [{ b64_json: PNG_B64, url: 'https://cdn.test/other.png' }] }));

    expect((await generateImage(args)).ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses to follow a non-http(s) url rather than becoming an SSRF primitive', async () => {
    fetch.mockResolvedValue(routerResponse({ data: [{ url: 'file:///etc/passwd' }] }));

    const r = await generateImage(args);

    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ImageErrorCodes.MALFORMED_RESPONSE);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a url that serves something that is not an image', async () => {
    fetch
      .mockResolvedValueOnce(routerResponse({ data: [{ url: 'https://cdn.test/oops' }] }))
      .mockResolvedValueOnce(binaryResponse(Buffer.from('<html>rate limited</html>')));

    expect((await generateImage(args)).errorCode).toBe(ImageErrorCodes.MALFORMED_RESPONSE);
  });

  it('classifies a failing image url by its own status', async () => {
    fetch
      .mockResolvedValueOnce(routerResponse({ data: [{ url: 'https://cdn.test/gone.png' }] }))
      .mockResolvedValueOnce(binaryResponse(Buffer.alloc(0), { status: 500 }));

    expect((await generateImage(args)).errorCode).toBe(ErrorCodes.UPSTREAM_ERROR);
  });
});

describe('generateImage — size caps', () => {
  it('rejects a base64 payload over the byte budget before allocating it', async () => {
    fetch.mockResolvedValue(routerResponse({ data: [{ b64_json: 'A'.repeat(4000) }] }));

    const r = await generateImage({ ...args, maxBytes: 100 });

    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ImageErrorCodes.IMAGE_TOO_LARGE);
    expect(r.retryable).toBe(false);
  });

  it('rejects an oversized response body on the declared content-length', async () => {
    fetch.mockResolvedValue(
      routerResponse({ data: [{ b64_json: PNG_B64 }] }, { headers: { 'content-length': '99999999' } }),
    );

    expect((await generateImage({ ...args, maxBytes: 1024 })).errorCode).toBe(ImageErrorCodes.IMAGE_TOO_LARGE);
  });

  it('rejects an oversized hosted image on its declared content-length', async () => {
    fetch
      .mockResolvedValueOnce(routerResponse({ data: [{ url: 'https://cdn.test/huge.png' }] }))
      .mockResolvedValueOnce(binaryResponse(PNG, { headers: { 'content-length': '99999999' } }));

    expect((await generateImage({ ...args, maxBytes: 1024 })).errorCode).toBe(ImageErrorCodes.IMAGE_TOO_LARGE);
  });
});

describe('generateImage — failures', () => {
  it('classifies an abort as a timeout and names the deadline', async () => {
    fetch.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        }),
    );

    const r = await generateImage({ ...args, timeoutMs: 20 });

    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ErrorCodes.TIMEOUT);
    expect(r.error).toBe('timed out after 20ms');
    expect(r.retryable).toBe(true);
  });

  it('classifies an unreachable router as a network error', async () => {
    const e = new TypeError('fetch failed');
    e.cause = { code: 'ECONNREFUSED' };
    fetch.mockRejectedValue(e);

    expect((await generateImage(args)).errorCode).toBe(ErrorCodes.NETWORK_ERROR);
  });

  it('surfaces a router with no media provider as no_image_model', async () => {
    fetch.mockResolvedValue(routerResponse('{"error":"no provider available for image generation"}', { status: 503 }));

    const r = await generateImage(args);

    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ImageErrorCodes.NO_IMAGE_MODEL);
    expect(r.retryable).toBe(false);
  });

  it('never puts a raw upstream key or URL into the returned error string', async () => {
    fetch.mockResolvedValue(
      routerResponse('upstream freellmapi-LEAKED123 said no at https://internal.test/x', { status: 500 }),
    );

    const r = await generateImage(args);

    expect(r.error).not.toMatch(/LEAKED123/);
    expect(r.error).not.toMatch(/internal\.test/);
  });

  it('classifies a 200 with no image entry as a malformed response', async () => {
    fetch.mockResolvedValue(routerResponse({ data: [] }));
    expect((await generateImage(args)).errorCode).toBe(ImageErrorCodes.MALFORMED_RESPONSE);
  });

  it('classifies a non-JSON 200 as a malformed response', async () => {
    fetch.mockResolvedValue(routerResponse('<html>gateway</html>'));
    expect((await generateImage(args)).errorCode).toBe(ImageErrorCodes.MALFORMED_RESPONSE);
  });

  it('rejects b64_json that is not actually base64', async () => {
    fetch.mockResolvedValue(routerResponse({ data: [{ b64_json: '!!! not base64 !!!' }] }));
    expect((await generateImage(args)).errorCode).toBe(ImageErrorCodes.MALFORMED_RESPONSE);
  });

  it('always returns rather than throwing', async () => {
    fetch.mockRejectedValue(new Error('total surprise'));
    const r = await generateImage(args);
    expect(r).toMatchObject({ ok: false, model: 'auto', errorCode: ErrorCodes.UNKNOWN });
    expect(typeof r.latencyMs).toBe('number');
  });
});

describe('describeImageFailure', () => {
  it('maps no_image_model to a 503 that names the operator fix', () => {
    const { status, body } = describeImageFailure(ImageErrorCodes.NO_IMAGE_MODEL);
    expect(status).toBe(503);
    expect(body.error).toBe('no_image_model');
    expect(body.message).toMatch(/media-capable provider key/i);
  });

  it.each([
    [ErrorCodes.TIMEOUT, 504, 'image_timeout'],
    [ErrorCodes.RATE_LIMITED, 429, 'image_quota_exhausted'],
    [ErrorCodes.AUTH_FAILURE, 502, 'image_auth_failure'],
    [ErrorCodes.UPSTREAM_ERROR, 502, 'image_upstream_error'],
    [ErrorCodes.NETWORK_ERROR, 502, 'image_upstream_error'],
    [ErrorCodes.BAD_REQUEST, 400, 'image_rejected'],
    [ImageErrorCodes.IMAGE_TOO_LARGE, 502, 'image_too_large'],
    [ErrorCodes.MALFORMED_RESPONSE, 502, 'image_failed'],
    [ErrorCodes.UNKNOWN, 502, 'image_failed'],
  ])('maps %s to %i %s', (code, status, error) => {
    expect(describeImageFailure(code)).toMatchObject({ status, body: { error } });
  });

  it('gives every code a non-empty human message and never interpolates upstream text', () => {
    for (const code of Object.values(ImageErrorCodes)) {
      const { body } = describeImageFailure(code);
      expect(body.message.length).toBeGreaterThan(20);
      // Fixed strings only — no status codes, hostnames or bodies leak through.
      expect(body.message).not.toMatch(/HTTP \d|http:\/\/|\bundefined\b/);
    }
  });
});

// The wire shape of a multimodal request, and the promise that a text-only
// request still looks exactly the way it always did.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { toMessageContent, listModels, callAgentModel, ErrorCodes } from '../server/freellmapiClient.js';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const JPEG = 'data:image/jpeg;base64,/9j/4AAQ';

describe('toMessageContent — text-only stays a plain string', () => {
  it('returns the string untouched when there are no images', () => {
    expect(toMessageContent('hello')).toBe('hello');
    expect(toMessageContent('hello', [])).toBe('hello');
    expect(toMessageContent('hello', undefined)).toBe('hello');
    expect(toMessageContent('hello', null)).toBe('hello');
  });

  it('never returns an array for a text-only turn — existing callers depend on it', () => {
    expect(Array.isArray(toMessageContent('hello', []))).toBe(false);
  });
});

describe('toMessageContent — multimodal parts', () => {
  it('emits the text part first, then one image_url part per image', () => {
    expect(toMessageContent('what is this?', [PNG, JPEG])).toEqual([
      { type: 'text', text: 'what is this?' },
      { type: 'image_url', image_url: { url: PNG } },
      { type: 'image_url', image_url: { url: JPEG } },
    ]);
  });

  it('omits the text part entirely when the user typed nothing', () => {
    expect(toMessageContent('', [PNG])).toEqual([{ type: 'image_url', image_url: { url: PNG } }]);
  });

  it('preserves image order', () => {
    const parts = toMessageContent('q', [PNG, JPEG, PNG]);
    expect(parts.slice(1).map((p) => p.image_url.url)).toEqual([PNG, JPEG, PNG]);
  });
});

describe('callAgentModel with multimodal content', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts the content parts through to the router verbatim', async () => {
    fetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: 'a cat' } }] }),
    });

    const messages = [
      { role: 'system', content: 'be helpful' },
      { role: 'user', content: toMessageContent('what is this?', [PNG]) },
    ];
    const result = await callAgentModel({
      baseUrl: 'http://router.test',
      apiKey: 'k',
      model: 'gemini-2.5-flash',
      messages,
    });

    expect(result.ok).toBe(true);
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body.model).toBe('gemini-2.5-flash');
    expect(body.messages[0].content).toBe('be helpful');
    expect(body.messages[1].content).toEqual([
      { type: 'text', text: 'what is this?' },
      { type: 'image_url', image_url: { url: PNG } },
    ]);
  });
});

describe('listModels', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('GETs /v1/models with the key and returns the parsed catalog', async () => {
    const payload = { object: 'list', data: [{ id: 'gemini-2.5-flash' }] };
    fetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => payload,
    });

    const result = await listModels({ baseUrl: 'http://router.test/', apiKey: 'k' });

    expect(result).toEqual({ ok: true, payload });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('http://router.test/v1/models');
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer k');
    expect(init.body).toBeUndefined();
  });

  it('classifies an HTTP failure without throwing', async () => {
    fetch.mockResolvedValue({
      ok: false,
      status: 401,
      headers: { get: () => null },
      text: async () => 'unauthorized',
    });

    const result = await listModels({ baseUrl: 'http://router.test', apiKey: 'bad' });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(ErrorCodes.AUTH_FAILURE);
    expect(result.error).toContain('HTTP 401');
  });

  it('classifies an unreachable router without throwing', async () => {
    const err = new TypeError('fetch failed');
    err.cause = { code: 'ECONNREFUSED' };
    fetch.mockRejectedValue(err);

    const result = await listModels({ baseUrl: 'http://router.test', apiKey: 'k' });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(ErrorCodes.NETWORK_ERROR);
  });

  it('classifies an unparseable catalog as a malformed response', async () => {
    fetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    });

    const result = await listModels({ baseUrl: 'http://router.test', apiKey: 'k' });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(ErrorCodes.MALFORMED_RESPONSE);
  });

  it('aborts on its own deadline rather than hanging a run', async () => {
    fetch.mockImplementation((_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    );

    const result = await listModels({ baseUrl: 'http://router.test', apiKey: 'k', timeoutMs: 10 });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(ErrorCodes.TIMEOUT);
    expect(result.error).toMatch(/within 10ms/);
  });
});

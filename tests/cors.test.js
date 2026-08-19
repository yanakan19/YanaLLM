// CORS middleware: the allowlist, the preflight, the default-closed posture
// and the null (file://) origin.
//
// These boot a tiny express app around the middleware rather than the whole
// server, because server/index.js reads process.env at import time and is
// cached by the module registry — a test that needs three different
// allowlists cannot get them from one import. The last describe block does
// exercise the real app to prove the default-closed default is what ships.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import {
  createCorsMiddleware,
  corsFromEnv,
  parseAllowedOrigins,
  parseBooleanEnv,
  normalizeOrigin,
} from '../server/cors.js';

/** Boot a throwaway app with the middleware in front of a couple of routes. */
async function boot(middleware) {
  const app = express();
  app.use(middleware);
  app.use(express.json());
  app.get('/api/live', (req, res) => res.json({ ok: true }));
  app.post('/api/chat', (req, res) => res.json({ ok: true, echo: req.body ?? null }));
  app.get('/embed.html', (req, res) => res.type('html').send('<!doctype html>'));
  app.use((req, res) => res.status(404).json({ error: 'not_found' }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe('normalizeOrigin', () => {
  it('keeps only the origin, so a pasted page URL configures the right thing', () => {
    expect(normalizeOrigin('https://example.com/embed.html?a=1')).toBe('https://example.com');
  });

  it('lowercases the host and drops a default port', () => {
    expect(normalizeOrigin('https://EXAMPLE.com:443')).toBe('https://example.com');
    expect(normalizeOrigin('https://example.com:8443')).toBe('https://example.com:8443');
  });

  it('refuses the wildcard — /api/chat spends real quota', () => {
    expect(normalizeOrigin('*')).toBeNull();
  });

  it('refuses a literal "null" entry so the opaque origin needs its own flag', () => {
    expect(normalizeOrigin('null')).toBeNull();
  });

  it('refuses non-http(s) schemes and unparseable junk', () => {
    expect(normalizeOrigin('file:///home/me/embed.html')).toBeNull();
    expect(normalizeOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizeOrigin('example.com')).toBeNull();
    expect(normalizeOrigin('')).toBeNull();
    expect(normalizeOrigin(undefined)).toBeNull();
  });
});

describe('parseAllowedOrigins', () => {
  it('splits on commas, trims, and de-duplicates', () => {
    const { origins } = parseAllowedOrigins(' https://a.example , https://b.example ,https://a.example/x ');
    expect(origins).toEqual(['https://a.example', 'https://b.example']);
  });

  it('reports the entries it threw out instead of dropping them silently', () => {
    const { origins, rejected } = parseAllowedOrigins('https://ok.example, *, nonsense');
    expect(origins).toEqual(['https://ok.example']);
    expect(rejected).toEqual(['*', 'nonsense']);
  });

  it('treats unset/empty as an empty list', () => {
    expect(parseAllowedOrigins(undefined).origins).toEqual([]);
    expect(parseAllowedOrigins('   ,  ,').origins).toEqual([]);
  });
});

describe('parseBooleanEnv', () => {
  it('only the literal "true" enables a flag', () => {
    expect(parseBooleanEnv('true')).toBe(true);
    expect(parseBooleanEnv('TRUE')).toBe(true);
    expect(parseBooleanEnv('1')).toBe(false);
    expect(parseBooleanEnv('yes')).toBe(false);
    expect(parseBooleanEnv(undefined)).toBe(false);
  });
});

describe('default closed (no configuration)', () => {
  let app;
  beforeAll(async () => {
    app = await boot(createCorsMiddleware({}));
  });
  afterAll(() => app.close());

  it('emits no CORS headers at all for a cross-origin GET', async () => {
    const res = await fetch(`${app.base}/api/live`, { headers: { Origin: 'https://anywhere.example' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('vary')).toBeNull();
  });

  it('does not intercept OPTIONS — current routing behaviour is untouched', async () => {
    const res = await fetch(`${app.base}/api/chat`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://anywhere.example', 'Access-Control-Request-Method': 'POST' },
    });
    // Falls through to the app's own 404, exactly as before this file existed.
    expect(res.status).toBe(404);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('reports itself as disabled', () => {
    expect(createCorsMiddleware({}).enabled).toBe(false);
    expect(createCorsMiddleware({ origins: [] }).enabled).toBe(false);
  });
});

describe('an allowed origin', () => {
  let app;
  beforeAll(async () => {
    app = await boot(createCorsMiddleware({ origins: ['https://embed.example', 'http://localhost:5173'] }));
  });
  afterAll(() => app.close());

  it('echoes the exact origin — never a wildcard', async () => {
    const res = await fetch(`${app.base}/api/live`, { headers: { Origin: 'https://embed.example' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://embed.example');
    expect(res.headers.get('access-control-allow-origin')).not.toBe('*');
  });

  it('sets Vary: Origin so a shared cache cannot leak one origin\'s headers to another', async () => {
    const res = await fetch(`${app.base}/api/live`, { headers: { Origin: 'https://embed.example' } });
    expect(res.headers.get('vary')).toBe('Origin');
  });

  it('never allows credentials — the app has no cookie or auth header to protect', async () => {
    const res = await fetch(`${app.base}/api/live`, { headers: { Origin: 'https://embed.example' } });
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('exposes Retry-After so a 429 can say how long to wait', async () => {
    const res = await fetch(`${app.base}/api/live`, { headers: { Origin: 'https://embed.example' } });
    expect(res.headers.get('access-control-expose-headers')).toContain('Retry-After');
  });

  it('answers the preflight with 204 and the methods/headers the API serves', async () => {
    const res = await fetch(`${app.base}/api/chat`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://embed.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://embed.example');
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
    expect(res.headers.get('access-control-allow-headers')).toContain('Content-Type');
    expect(res.headers.get('access-control-max-age')).toBe('600');
    expect(await res.text()).toBe('');
  });

  it('lets the actual POST through with the header attached', async () => {
    const res = await fetch(`${app.base}/api/chat`, {
      method: 'POST',
      headers: { Origin: 'https://embed.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://embed.example');
    expect((await res.json()).echo).toEqual({ message: 'hi' });
  });

  it('leaves same-origin/no-Origin callers (curl, health checks) completely alone', async () => {
    const res = await fetch(`${app.base}/api/live`);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('vary')).toBeNull();
  });

  it('does not guard non-API paths — the static page is public anyway', async () => {
    const res = await fetch(`${app.base}/embed.html`, { headers: { Origin: 'https://embed.example' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('a disallowed origin', () => {
  let app;
  beforeAll(async () => {
    app = await boot(createCorsMiddleware({ origins: ['https://embed.example'] }));
  });
  afterAll(() => app.close());

  it('gets no Access-Control-Allow-Origin, so the browser blocks the read', async () => {
    const res = await fetch(`${app.base}/api/live`, { headers: { Origin: 'https://evil.example' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('vary')).toBe('Origin');
  });

  it('is not matched by suffix — evil-embed.example must not pass as embed.example', async () => {
    for (const origin of ['https://evil-embed.example', 'https://embed.example.evil.com', 'http://embed.example']) {
      const res = await fetch(`${app.base}/api/live`, { headers: { Origin: origin } });
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('fails the preflight with an explicit 403 that names the reason', async () => {
    const res = await fetch(`${app.base}/api/chat`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe('cors_origin_not_allowed');
    expect(body.message).toContain('https://evil.example');
  });
});

describe('the null origin (file:// pages)', () => {
  it('is rejected by default, even with a populated allowlist', async () => {
    const app = await boot(createCorsMiddleware({ origins: ['https://embed.example'] }));
    const res = await fetch(`${app.base}/api/live`, { headers: { Origin: 'null' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    await app.close();
  });

  it('is not implied by listing "null" in CORS_ALLOWED_ORIGINS', async () => {
    const middleware = corsFromEnv({ CORS_ALLOWED_ORIGINS: 'null' }, { warn: () => {} });
    expect(middleware.allowNullOrigin).toBe(false);
    expect(middleware.enabled).toBe(false);
  });

  it('is allowed only by the explicit opt-in, and then echoed as "null"', async () => {
    const app = await boot(createCorsMiddleware({ allowNullOrigin: true }));
    const res = await fetch(`${app.base}/api/live`, { headers: { Origin: 'null' } });
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    await app.close();
  });

  it('opting in to null does not open any named origin', async () => {
    const app = await boot(createCorsMiddleware({ allowNullOrigin: true }));
    const res = await fetch(`${app.base}/api/live`, { headers: { Origin: 'https://evil.example' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    await app.close();
  });

  it('preflights from a null origin work once opted in', async () => {
    const app = await boot(createCorsMiddleware({ allowNullOrigin: true }));
    const res = await fetch(`${app.base}/api/chat`, {
      method: 'OPTIONS',
      headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    await app.close();
  });
});

describe('corsFromEnv', () => {
  it('is disabled when neither env var is set', () => {
    expect(corsFromEnv({}).enabled).toBe(false);
  });

  it('reads the allowlist and the null opt-in independently', () => {
    const m = corsFromEnv({ CORS_ALLOWED_ORIGINS: 'https://a.example', CORS_ALLOW_NULL_ORIGIN: 'true' });
    expect(m.origins).toEqual(['https://a.example']);
    expect(m.allowNullOrigin).toBe(true);
    expect(m.enabled).toBe(true);
  });

  it('warns about entries it could not use', () => {
    const warnings = [];
    corsFromEnv({ CORS_ALLOWED_ORIGINS: 'https://a.example, *' }, { warn: (m) => warnings.push(m) });
    expect(warnings.join(' ')).toContain('*');
  });
});

describe('the real server, unconfigured', () => {
  // No CORS env vars are set in the test process, so this asserts the posture
  // an existing deployment gets after this change: unchanged.
  let base;
  let server;
  beforeAll(async () => {
    const { app } = await import('../server/index.js');
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it('ships default-closed: a cross-origin request gets no CORS headers', async () => {
    const res = await fetch(`${base}/api/live`, { headers: { Origin: 'https://embed.example' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('still serves the embed page itself', async () => {
    const res = await fetch(`${base}/embed.html`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('YanaLLM Council');
  });
});

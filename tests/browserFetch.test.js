// Tests for the browser transport that do NOT need a browser.
//
// The guard proxy is the load-bearing SSRF control for the browser path, and
// it is plain Node — so it is exercised here, in `npm test`, on a machine with
// no Chromium at all. The Chromium-requiring half lives in e2e/ and runs from
// `npm run test:e2e`.

import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';

import {
  createGuardProxy,
  loadBrowserRuntime,
  setPlaywrightLoader,
  fetchUrlWithBrowser,
  BROWSER_ENABLED,
  BROWSER_RENDER_BY_DEFAULT,
} from '../server/browserFetch.js';
import { gatherWebContext } from '../server/webRetrieval.js';
import { validateChatRequest } from '../server/index.js';

function startFixture(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function proxied(proxy, absoluteUrl, { auth = true } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (auth) {
      headers['Proxy-Authorization'] =
        `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}`;
    }
    const req = http.request(
      { host: '127.0.0.1', port: proxy.port, method: 'GET', path: absoluteUrl, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
        res.on('close', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      },
    );
    // Hitting the byte budget destroys the socket mid-body on purpose, which
    // the client sees as a hang-up. That is the enforcement working.
    req.on('error', () => resolve({ status: 0, body: '', hangup: true }));
    req.end();
  });
}

function connectThrough(proxy, target) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxy.port,
      method: 'CONNECT',
      path: target,
      headers: {
        'Proxy-Authorization': `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}`,
      },
    });
    req.on('connect', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode });
    });
    // A refusal is written as a raw status line and the socket closed, which
    // surfaces as a socket error rather than a 'connect' event.
    req.on('error', () => resolve({ status: 0 }));
    req.on('response', (res) => resolve({ status: res.statusCode }));
    req.end();
  });
}

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
  setPlaywrightLoader(null);
});

describe('deployment flags', () => {
  it('browser rendering is off unless a deployment opts in', () => {
    // Nothing in the test environment sets WEB_BROWSER_*, so this is the
    // shipped default: fetch path only.
    expect(BROWSER_ENABLED).toBe(false);
    expect(BROWSER_RENDER_BY_DEFAULT).toBe(false);
  });
});

describe('the `browser` request field', () => {
  it('follows the absent-key convention', () => {
    expect(validateChatRequest({ message: 'hi' })).toEqual({ message: 'hi' });
  });

  it('is echoed back when supplied, either way', () => {
    expect(validateChatRequest({ message: 'hi', browser: true })).toEqual({ message: 'hi', browser: true });
    expect(validateChatRequest({ message: 'hi', browser: false })).toEqual({ message: 'hi', browser: false });
  });

  it('rejects a non-boolean', () => {
    const res = validateChatRequest({ message: 'hi', browser: 'yes' });
    expect(res.error.status).toBe(400);
    expect(res.error.body.error).toBe('invalid_browser');
  });
});

describe('optional dependency absence', () => {
  it('reports unavailable rather than throwing when playwright is not installed', async () => {
    setPlaywrightLoader(async () => {
      const err = new Error("Cannot find module 'playwright-core'");
      err.code = 'ERR_MODULE_NOT_FOUND';
      throw err;
    });
    const runtime = await loadBrowserRuntime();
    expect(runtime.ok).toBe(false);
    expect(runtime.reason).toMatch(/playwright-core is not installed/);
  });

  it('fetchUrlWithBrowser fails soft with browser_unavailable', async () => {
    setPlaywrightLoader(async () => {
      throw new Error('nope');
    });
    const res = await fetchUrlWithBrowser('https://example.com/');
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('browser_unavailable');
    expect(res.transport).toBe('browser');
  });

  it('a playwright build with no Chromium downloaded is also unavailable', async () => {
    setPlaywrightLoader(async () => ({
      chromium: {
        executablePath() {
          throw new Error('Executable does not exist');
        },
      },
    }));
    const runtime = await loadBrowserRuntime();
    expect(runtime.ok).toBe(false);
    expect(runtime.reason).toMatch(/no Chromium build available/);
  });
});

describe('gatherWebContext escalation', () => {
  const thin = async (url) => ({ ok: true, url, finalUrl: url, title: 'App', text: 'Loading…', truncated: false });
  const solid = async (url) => ({
    ok: true,
    url,
    finalUrl: url,
    title: 'Article',
    text: 'x'.repeat(1200),
    truncated: false,
  });

  it('never reaches for a browser when renderJs is off', async () => {
    let called = 0;
    const res = await gatherWebContext({
      message: 'read https://example.com/app',
      deps: {
        fetchUrl: thin,
        fetchUrlWithBrowser: async (url) => {
          called += 1;
          return { ok: true, url, text: 'rendered' };
        },
      },
    });
    expect(called).toBe(0);
    expect(res.ok).toBe(true);
  });

  it('does not reach for a browser when the plain fetch already read the page', async () => {
    let called = 0;
    await gatherWebContext({
      message: 'read https://example.com/article',
      renderJs: true,
      deps: {
        fetchUrl: solid,
        fetchUrlWithBrowser: async (url) => {
          called += 1;
          return { ok: true, url, text: 'rendered' };
        },
      },
    });
    expect(called).toBe(0);
  });

  it('escalates to the browser when the plain fetch came back thin', async () => {
    const res = await gatherWebContext({
      message: 'read https://example.com/app',
      renderJs: true,
      deps: {
        fetchUrl: thin,
        fetchUrlWithBrowser: async (url) => ({
          ok: true,
          url,
          finalUrl: url,
          title: 'App',
          text: 'the real content only JavaScript produces',
          transport: 'browser',
        }),
      },
    });
    expect(res.ok).toBe(true);
    expect(res.extraContext).toMatch(/the real content only JavaScript produces/);
  });

  it('escalates when the plain fetch extracted nothing at all', async () => {
    const res = await gatherWebContext({
      message: 'read https://example.com/spa',
      renderJs: true,
      deps: {
        fetchUrl: async (url) => ({ ok: false, url, errorCode: 'empty_extraction', reason: 'no readable text' }),
        fetchUrlWithBrowser: async (url) => ({ ok: true, url, finalUrl: url, title: 'SPA', text: 'rendered body text' }),
      },
    });
    expect(res.ok).toBe(true);
    expect(res.extraContext).toMatch(/rendered body text/);
  });

  it('keeps the fetch result and notes why when the browser is unavailable', async () => {
    const res = await gatherWebContext({
      message: 'read https://example.com/app',
      renderJs: true,
      deps: {
        fetchUrl: thin,
        fetchUrlWithBrowser: async (url) => ({
          ok: false,
          url,
          errorCode: 'browser_unavailable',
          reason: 'playwright-core is not installed',
        }),
      },
    });
    expect(res.ok).toBe(true);
    expect(res.extraContext).toMatch(/Loading…/);
    expect(res.notes.join(' ')).toMatch(/browser rendering unavailable/);
  });
});

describe('guard proxy', () => {
  it('demands its per-request credentials', async () => {
    const proxy = await createGuardProxy({});
    cleanups.push(() => proxy.close());
    const res = await proxied(proxy, 'http://example.com/', { auth: false });
    expect(res.status).toBe(407);
  });

  it('passes a request the existing SSRF check admits, and pins the socket', async () => {
    const fixture = await startFixture((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>fixture body</body></html>');
    });
    cleanups.push(() => new Promise((r) => fixture.server.close(r)));
    const proxy = await createGuardProxy({ allowPrivateAddresses: [`127.0.0.1:${fixture.port}`] });
    cleanups.push(() => proxy.close());

    const res = await proxied(proxy, `http://127.0.0.1:${fixture.port}/`);
    expect(res.status).toBe(200);
    expect(res.body).toMatch(/fixture body/);
    expect(proxy.stats.blocked).toEqual([]);
  });

  it('refuses a private address that is not the exempted fixture', async () => {
    const fixture = await startFixture((req, res) => res.end('secret'));
    cleanups.push(() => new Promise((r) => fixture.server.close(r)));
    // Exempt a DIFFERENT port, so the SSRF policy is the only thing deciding.
    const proxy = await createGuardProxy({ allowPrivateAddresses: [`127.0.0.1:${fixture.port + 1}`] });
    cleanups.push(() => proxy.close());

    const res = await proxied(proxy, `http://127.0.0.1:${fixture.port}/`);
    expect(res.status).toBe(403);
    expect(res.body).toMatch(/loopback/);
    expect(proxy.stats.blocked.length).toBe(1);
  });

  it('refuses cloud instance metadata', async () => {
    const proxy = await createGuardProxy({});
    cleanups.push(() => proxy.close());
    const res = await proxied(proxy, 'http://169.254.169.254/latest/meta-data/');
    expect(res.status).toBe(403);
    expect(res.body).toMatch(/link-local/);
  });

  it('refuses a non-http scheme', async () => {
    const proxy = await createGuardProxy({});
    cleanups.push(() => proxy.close());
    const res = await proxied(proxy, 'file:///etc/passwd');
    expect(res.status).toBe(403);
  });

  it('refuses a CONNECT tunnel to a private address', async () => {
    const proxy = await createGuardProxy({});
    cleanups.push(() => proxy.close());
    const res = await connectThrough(proxy, '127.0.0.1:443');
    expect(res.status).not.toBe(200);
    expect(proxy.stats.blocked.length).toBe(1);
    expect(proxy.stats.blocked[0].reason).toMatch(/loopback/);
  });

  it('refuses a CONNECT tunnel to a port outside the allowed set', async () => {
    const proxy = await createGuardProxy({});
    cleanups.push(() => proxy.close());
    const res = await connectThrough(proxy, 'example.com:6379');
    expect(res.status).not.toBe(200);
    expect(proxy.stats.blocked[0].reason).toMatch(/port 6379/);
  });

  it('stops reading once the whole-page byte budget is spent', async () => {
    const fixture = await startFixture((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('a'.repeat(50_000));
    });
    cleanups.push(() => new Promise((r) => fixture.server.close(r)));
    const proxy = await createGuardProxy({
      allowPrivateAddresses: [`127.0.0.1:${fixture.port}`],
      maxBytes: 2000,
    });
    cleanups.push(() => proxy.close());

    await proxied(proxy, `http://127.0.0.1:${fixture.port}/`);
    // Enforcement is at chunk granularity: the chunk that crosses the line is
    // counted whole and then the socket is destroyed, so a single-chunk body
    // can overshoot by that chunk. What is guaranteed is that nothing further
    // is read once the budget is gone.
    expect(proxy.stats.budgetExceeded).toBe(true);

    // And once the budget is gone, further requests are refused outright.
    const after = await proxied(proxy, `http://127.0.0.1:${fixture.port}/again`);
    expect(after.status).toBe(509);
  });
});

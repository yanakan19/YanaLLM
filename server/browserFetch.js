// Browser-rendered web retrieval — an OPT-IN transport for the retrieval
// pipeline in server/webRetrieval.js. Off by default, everywhere.
//
// ===========================================================================
// READ THIS BEFORE TOUCHING ANYTHING: how the SSRF guarantee differs from the
// fetch path.
// ===========================================================================
//
// server/webRetrieval.js resolves a hostname ONCE, decides on the resulting
// addresses, and then hands node:http a `lookup` that can only ever return
// those exact addresses. The socket therefore lands on the address that was
// vetted — DNS rebinding (public answer during the check, 127.0.0.1 during
// the connect) has nowhere to happen. That is a *complete* guarantee for that
// transport.
//
// Chromium does its own DNS and its own connections. Playwright exposes no
// hook that lets us hand it a pinned resolver. So a browser transport cannot
// reproduce that guarantee by construction; it can only be boxed in. This
// module boxes it in three ways at once:
//
//   1. GUARD PROXY (the load-bearing one). Chromium is launched with a
//      per-request HTTP proxy that this process runs on 127.0.0.1, with
//      Proxy-Authorization credentials generated per request. When Chromium
//      speaks to a proxy it does NOT resolve the origin host at all: it sends
//      `GET http://host/path` or `CONNECT host:443` and lets the proxy do the
//      resolving. The proxy runs the EXISTING checkUrlAllowed() from
//      webRetrieval.js (imported, never re-implemented) on every request and
//      every CONNECT, and then opens the upstream socket with the EXISTING
//      pinnedLookup() against the addresses that check returned — for CONNECT
//      it dials the vetted IP literal directly. So the connections that
//      actually carry bytes are pinned exactly as the fetch path's are.
//
//   2. --host-resolver-rules=MAP * ~NOTFOUND (excluding the proxy's own
//      loopback address). Anything inside Chromium that tries to resolve a
//      name outside the proxy path fails to resolve at all.
//
//   3. context.route() on every request: the URL is re-validated in-process
//      (scheme, credentials, host, address, port) before Chromium is allowed
//      to issue it, navigation-redirect hops are counted, and the byte budget
//      can abort in flight. This is the layer that sees full URLs, which the
//      proxy cannot for HTTPS.
//
// RESIDUAL RISK, stated plainly:
//
//   * Inside a CONNECT tunnel the proxy sees only `host:port` and encrypted
//     bytes. Per-URL policy inside an HTTPS origin rests on layer 3 alone,
//     which lives in the same process as the renderer's controller but is
//     driven by Chromium's own reporting of what it is about to fetch. If
//     Chromium is compromised, layer 3 is compromised with it; layers 1 and 2
//     still hold, so a compromised renderer still cannot reach a private
//     address or an unvetted name.
//   * The byte budget on an HTTPS tunnel counts ciphertext, so it is a close
//     approximation rather than an exact body-size cap.
//   * checkUrlAllowed() runs once per request URL, and Chromium then makes
//     the connection through the proxy, which re-checks and re-resolves.
//     Between the two resolutions a name could change answer — but the
//     proxy's own check is the one the socket is pinned to, so a rebind wins
//     nothing.
//   * Chromium itself is a large attacker-facing binary that the fetch path
//     does not have. A renderer sandbox escape is a class of risk that simply
//     does not exist for node:http + a regex extractor. This is the real cost
//     of the feature, and it is why the flag defaults to off.
//
// Also here: hard caps mirroring the fetch path (wall clock, byte budget,
// redirect hops, extracted characters), downloads blocked, service workers
// blocked, all permissions denied, one shared browser, one context per
// request, contexts always closed in a finally, and a semaphore on how many
// contexts may exist at once.
//
// Playwright is an OPTIONAL dependency and is imported lazily. If it is not
// installed, or the Chromium build it wants is missing, everything here
// returns `{ ok: false, errorCode: 'browser_unavailable' }` and the caller
// falls back to the fetch path. The app runs, and the whole test suite
// passes, on a machine with no Chromium at all.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';

import {
  DEFAULTS,
  checkUrlAllowed,
  pinnedLookup,
  extractReadableText,
} from './webRetrieval.js';

export const BROWSER_DEFAULTS = Object.freeze({
  // Whole-render deadline, navigation and settle included.
  timeoutMs: Number(process.env.WEB_BROWSER_TIMEOUT_MS) || 15_000,
  // Bytes across the WHOLE page load, sub-resources included. Much larger
  // than the fetch path's per-response cap because a real page load is many
  // responses; it is still a hard ceiling.
  maxBytes: Number(process.env.WEB_BROWSER_MAX_BYTES) || 4 * 1024 * 1024,
  maxRedirects: Number(process.env.WEB_MAX_REDIRECTS) || 3,
  maxChars: Number(process.env.WEB_PAGE_MAX_CHARS) || DEFAULTS.pageMaxChars,
  // How many browser contexts may be open at once. Each one costs real RAM.
  maxContexts: Number(process.env.WEB_BROWSER_MAX_CONTEXTS) || 2,
  // How long to let the page settle after DOMContentLoaded before reading it.
  settleMs: Number(process.env.WEB_BROWSER_SETTLE_MS) || 2500,
});

/** Deployment switch. OFF unless a deployment explicitly turns it on. */
export const BROWSER_ENABLED = process.env.WEB_BROWSER_ENABLED === 'true';

/**
 * Whether a web-enabled request renders in a browser without asking. Still
 * gated behind BROWSER_ENABLED; a deployment that wants the upgrade for every
 * user sets both, one that wants it per API call sets only the first.
 */
export const BROWSER_RENDER_BY_DEFAULT = process.env.WEB_BROWSER_DEFAULT === 'true';

/**
 * Escalation threshold: if the cheap fetch path produced fewer than this many
 * characters, the page is probably JS-rendered and worth a browser.
 */
export const BROWSER_MIN_CHARS = Number(process.env.WEB_BROWSER_MIN_CHARS) || 400;

const USER_AGENT =
  process.env.WEB_USER_AGENT ||
  'Mozilla/5.0 (compatible; YanaLLM-Council/0.1; +https://github.com/yanakan19/YanaLLM)';

// Resource types we refuse outright. Images/media/fonts cannot contribute to
// extracted text and are most of a page's bytes and memory.
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'media', 'font']);

// ---------------------------------------------------------------------------
// Optional dependency loading
// ---------------------------------------------------------------------------

let loader = async () => import('playwright-core');

/** Test seam: replace how playwright is loaded (or simulate its absence). */
export function setPlaywrightLoader(fn) {
  loader = fn ?? (async () => import('playwright-core'));
  availability = null;
}

let availability = null;

/**
 * `{ ok: true, chromium }` when playwright-core AND a Chromium build are both
 * present, `{ ok: false, reason }` otherwise. Memoised; never throws.
 */
export async function loadBrowserRuntime() {
  if (availability) return availability;
  let mod;
  try {
    mod = await loader();
  } catch (err) {
    availability = {
      ok: false,
      reason: `playwright-core is not installed (${err?.code ?? err?.message ?? 'import failed'})`,
    };
    return availability;
  }
  const chromium = mod?.chromium ?? mod?.default?.chromium;
  if (!chromium) {
    availability = { ok: false, reason: 'playwright-core exposes no chromium launcher' };
    return availability;
  }
  let executablePath = null;
  try {
    executablePath = chromium.executablePath();
  } catch (err) {
    availability = { ok: false, reason: `no Chromium build available (${err?.message ?? err})` };
    return availability;
  }
  if (executablePath && !fs.existsSync(executablePath)) {
    availability = {
      ok: false,
      reason: `Chromium is not downloaded at ${executablePath} (run "npx playwright install chromium")`,
    };
    return availability;
  }
  availability = { ok: true, chromium, executablePath };
  return availability;
}

/** True when a browser render could actually be attempted right now. */
export async function browserAvailable() {
  return (await loadBrowserRuntime()).ok;
}

// ---------------------------------------------------------------------------
// The guard proxy
// ---------------------------------------------------------------------------

function sanitiseRequestHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'proxy-authorization' || lower === 'proxy-connection' || lower === 'connection') continue;
    out[key] = value;
  }
  // Keep the byte cap honest, same reasoning as the fetch path.
  out['accept-encoding'] = 'identity';
  return out;
}

/**
 * Starts an HTTP proxy on 127.0.0.1 that admits a request only if the
 * EXISTING checkUrlAllowed() admits it, and pins every upstream socket to the
 * addresses that check returned.
 *
 * Returns `{ server, port, username, password, stats, close }`.
 */
export async function createGuardProxy(options = {}) {
  const {
    allowPrivateAddresses = false,
    routerBaseUrl,
    maxBytes = BROWSER_DEFAULTS.maxBytes,
    timeoutMs = BROWSER_DEFAULTS.timeoutMs,
  } = options;

  const username = 'yana';
  const password = crypto.randomBytes(18).toString('hex');
  const expected = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;

  const stats = { bytes: 0, requests: 0, blocked: [], budgetExceeded: false };
  const sockets = new Set();

  const overBudget = () => stats.bytes >= maxBytes;
  const count = (n) => {
    stats.bytes += n;
    if (overBudget()) stats.budgetExceeded = true;
  };

  const authorised = (req) => {
    const header = req.headers['proxy-authorization'];
    if (!header) return false;
    const a = Buffer.from(String(header));
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  const server = http.createServer();

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  server.on('request', async (req, res) => {
    if (!authorised(req)) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="yana-guard"' });
      return res.end();
    }
    if (overBudget()) {
      stats.blocked.push({ url: req.url, reason: 'page byte budget exhausted' });
      res.writeHead(509);
      return res.end();
    }
    stats.requests += 1;

    const verdict = await checkUrlAllowed(req.url, { allowPrivateAddresses, routerBaseUrl });
    if (!verdict.ok) {
      stats.blocked.push({ url: String(req.url), reason: verdict.reason, errorCode: verdict.errorCode });
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end(`blocked by guard proxy: ${verdict.reason}`);
    }

    const mod = verdict.url.protocol === 'https:' ? https : http;
    const upstream = mod.request(
      verdict.url,
      {
        method: req.method,
        headers: sanitiseRequestHeaders(req.headers),
        lookup: pinnedLookup(verdict.addresses),
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.on('data', (chunk) => {
          count(chunk.length);
          if (overBudget()) {
            upRes.destroy();
            res.destroy();
            return;
          }
          res.write(chunk);
        });
        upRes.on('end', () => res.end());
        upRes.on('error', () => res.destroy());
      },
    );
    upstream.setTimeout(timeoutMs, () => upstream.destroy());
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });

  // HTTPS. Chromium hands us `host:port` and never resolves it itself.
  server.on('connect', async (req, clientSocket, head) => {
    const refuse = (code, why) => {
      stats.blocked.push({ url: String(req.url), reason: why });
      clientSocket.end(`HTTP/1.1 ${code}\r\n\r\n`);
    };
    if (!authorised(req)) {
      return clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="yana-guard"\r\n\r\n');
    }
    if (overBudget()) return refuse('509 Bandwidth Limit Exceeded', 'page byte budget exhausted');

    const raw = String(req.url ?? '');
    const idx = raw.lastIndexOf(':');
    const host = idx > 0 ? raw.slice(0, idx) : raw;
    const port = idx > 0 ? Number(raw.slice(idx + 1)) : 443;
    if (!host || !Number.isInteger(port)) return refuse('400 Bad Request', 'unparseable CONNECT target');

    stats.requests += 1;
    const verdict = await checkUrlAllowed(`https://${host}:${port}/`, { allowPrivateAddresses, routerBaseUrl });
    if (!verdict.ok) return refuse('403 Forbidden', verdict.reason);

    // Dial the vetted address literal, NOT the name: no second resolution can
    // occur, which is the same property pinnedLookup gives the fetch path.
    const target = verdict.addresses[0];
    const upstream = net.connect({ host: target.address, port, family: target.family }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) {
        count(head.length);
        upstream.write(head);
      }
      upstream.on('data', (chunk) => {
        count(chunk.length);
        if (overBudget()) {
          upstream.destroy();
          clientSocket.destroy();
          return;
        }
        clientSocket.write(chunk);
      });
      clientSocket.on('data', (chunk) => upstream.write(chunk));
      upstream.on('end', () => clientSocket.end());
      clientSocket.on('end', () => upstream.end());
    });
    upstream.setTimeout(timeoutMs, () => upstream.destroy());
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    server,
    port: server.address().port,
    username,
    password,
    stats,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// ---------------------------------------------------------------------------
// Shared browser + context semaphore
// ---------------------------------------------------------------------------

let browserPromise = null;
let liveContexts = 0;
const waiters = [];

function acquireContextSlot(maxContexts) {
  if (liveContexts < maxContexts) {
    liveContexts += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiters.push(resolve));
}

function releaseContextSlot() {
  const next = waiters.shift();
  if (next) return next();
  liveContexts = Math.max(0, liveContexts - 1);
}

function launchArgs() {
  const args = [
    // Belt to the proxy's braces: nothing inside Chromium may resolve a name
    // for itself. The proxy is reached by IP literal, which needs no DNS.
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
    '--metrics-recording-only',
    '--mute-audio',
  ];
  // --no-sandbox removes Chromium's own renderer sandbox: a renderer exploit
  // then runs with the app's privileges instead of being contained. Prefer a
  // container that permits user namespaces (Docker's default seccomp profile
  // plus --cap-add=SYS_ADMIN, or a rootless runtime) and leave this unset.
  if (process.env.WEB_BROWSER_NO_SANDBOX === 'true') {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }
  return args;
}

async function sharedBrowser() {
  if (browserPromise) return browserPromise;
  browserPromise = (async () => {
    const runtime = await loadBrowserRuntime();
    if (!runtime.ok) throw new Error(runtime.reason);
    return runtime.chromium.launch({ headless: true, args: launchArgs() });
  })();
  browserPromise.catch(() => {
    browserPromise = null;
  });
  return browserPromise;
}

/** Closes the shared browser. Safe to call when none was ever launched. */
export async function closeBrowser() {
  const pending = browserPromise;
  browserPromise = null;
  if (!pending) return;
  try {
    const browser = await pending;
    await browser.close();
  } catch {
    /* already gone */
  }
}

// ---------------------------------------------------------------------------
// The transport
// ---------------------------------------------------------------------------

/**
 * Renders `rawUrl` in Chromium and returns its readable text. Never throws.
 * Shape-compatible with webRetrieval.js's fetchUrl(), so it is a drop-in
 * `deps.fetchUrl` for gatherWebContext().
 *
 * Success: `{ ok: true, url, finalUrl, title, text, truncated, bytes, status, transport: 'browser' }`
 * Failure: `{ ok: false, url, errorCode, reason, transport: 'browser' }`
 */
export async function fetchUrlWithBrowser(rawUrl, options = {}) {
  const {
    timeoutMs = BROWSER_DEFAULTS.timeoutMs,
    maxBytes = BROWSER_DEFAULTS.maxBytes,
    maxRedirects = BROWSER_DEFAULTS.maxRedirects,
    maxChars = BROWSER_DEFAULTS.maxChars,
    maxContexts = BROWSER_DEFAULTS.maxContexts,
    settleMs = BROWSER_DEFAULTS.settleMs,
    allowPrivateAddresses = false,
    routerBaseUrl,
  } = options;

  const url = String(rawUrl);
  const fail = (errorCode, reason) => ({ ok: false, url, errorCode, reason, transport: 'browser' });

  const runtime = await loadBrowserRuntime();
  if (!runtime.ok) return fail('browser_unavailable', runtime.reason);

  // The entry URL is checked here too, so an obviously-bad URL never costs a
  // browser context. The proxy checks it again for real.
  const entry = await checkUrlAllowed(url, { allowPrivateAddresses, routerBaseUrl });
  if (!entry.ok) return fail(entry.errorCode, entry.reason);

  let browser;
  try {
    browser = await sharedBrowser();
  } catch (err) {
    return fail('browser_unavailable', `could not launch Chromium (${err?.message ?? err})`);
  }

  await acquireContextSlot(maxContexts);
  let proxy = null;
  let context = null;
  const deadline = Date.now() + timeoutMs;

  try {
    proxy = await createGuardProxy({ allowPrivateAddresses, routerBaseUrl, maxBytes, timeoutMs });

    context = await browser.newContext({
      proxy: {
        server: `http://127.0.0.1:${proxy.port}`,
        username: proxy.username,
        password: proxy.password,
      },
      userAgent: USER_AGENT,
      locale: 'en-US',
      serviceWorkers: 'block',
      acceptDownloads: false,
      javaScriptEnabled: true,
      viewport: { width: 1280, height: 900 },
      permissions: [],
      bypassCSP: false,
    });
    // Deny geolocation/camera/mic/notifications explicitly rather than
    // relying on the default: `permissions: []` sets the grant list, this
    // clears anything the browser might otherwise carry over.
    await context.clearPermissions();

    let navigations = 0;
    let routeBlock = null;

    await context.route('**/*', async (route, request) => {
      const target = request.url();
      if (proxy.stats.budgetExceeded) {
        routeBlock ??= 'page byte budget exhausted';
        return route.abort('failed');
      }
      if (BLOCKED_RESOURCE_TYPES.has(request.resourceType())) return route.abort('blockedbyclient');
      if (request.isNavigationRequest() && request.frame()?.parentFrame() === null) {
        navigations += 1;
        if (navigations > maxRedirects + 1) {
          routeBlock ??= `more than ${maxRedirects} redirects`;
          return route.abort('failed');
        }
      }
      const verdict = await checkUrlAllowed(target, { allowPrivateAddresses, routerBaseUrl });
      if (!verdict.ok) {
        routeBlock ??= verdict.reason;
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });

    const page = await context.newPage();
    // Belt for acceptDownloads: cancel anything that still becomes one.
    page.on('download', (download) => download.cancel().catch(() => {}));
    page.on('dialog', (dialog) => dialog.dismiss().catch(() => {}));

    let response;
    try {
      response = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: Math.max(1000, deadline - Date.now()),
      });
    } catch (err) {
      if (routeBlock) return fail('blocked_navigation', routeBlock);
      const message = String(err?.message ?? err);
      if (/Timeout/i.test(message)) return fail('timeout', `no render within ${timeoutMs}ms`);
      return fail('network_error', message.split('\n')[0]);
    }

    // Best-effort settle for client-rendered content, inside the deadline.
    const settleBudget = Math.min(settleMs, Math.max(0, deadline - Date.now()));
    if (settleBudget > 0) {
      await page
        .waitForLoadState('networkidle', { timeout: settleBudget })
        .catch(() => {});
    }

    const status = response?.status() ?? 0;
    if (status >= 400) {
      return { ...fail('http_error', `HTTP ${status}`), status };
    }

    let html;
    try {
      html = await page.content();
    } catch (err) {
      return fail('render_failed', String(err?.message ?? err).split('\n')[0]);
    }

    const extracted = extractReadableText(html, { maxChars });
    if (!extracted.text.trim()) {
      return fail('empty_extraction', 'the rendered page produced no readable text');
    }

    return {
      ok: true,
      url,
      finalUrl: page.url(),
      title: extracted.title || '',
      text: extracted.text,
      truncated: Boolean(extracted.truncated) || proxy.stats.budgetExceeded,
      bytesTruncated: proxy.stats.budgetExceeded,
      bytes: proxy.stats.bytes,
      status: status || 200,
      transport: 'browser',
      blocked: proxy.stats.blocked.slice(0, 10),
    };
  } catch (err) {
    return fail('render_failed', String(err?.message ?? err).split('\n')[0]);
  } finally {
    try {
      await context?.close();
    } catch {
      /* nothing left to close */
    }
    try {
      await proxy?.close();
    } catch {
      /* nothing left to close */
    }
    releaseContextSlot();
  }
}

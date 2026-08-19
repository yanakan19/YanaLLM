// The standalone embed page, driven in a real browser against the real server.
//
// Three deployment cases, and the CORS behaviour is only real in a browser —
// curl will happily read a response with no Access-Control-Allow-Origin, so a
// server-side test can prove the headers are right but never that the page
// works. Hence this file:
//
//   (a) served by the app itself      → same-origin, no CORS involved
//   (c) hosted on another origin      → allowed and blocked, both asserted
//
// The `file://` case (b) is exercised in tests/cors.test.js at the header
// level; Chromium's handling of local file access is a moving target and a
// browser assertion on it would be a flake generator, not a guarantee.
//
// Runs from `npm run test:e2e` only.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { startApp, launchChromium, PLAIN_ANSWER } from './harness.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EMBED_PATH = path.join(__dirname, '..', 'public', 'embed.html');

/**
 * A second origin that serves ONLY embed.html. Deliberately not the app: the
 * point is a page whose origin differs from the API's, which is exactly the
 * situation CORS governs.
 */
async function startStaticOrigin() {
  const html = await readFile(EMBED_PATH, 'utf8');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin, close: () => new Promise((r) => server.close(r)) };
}

let app;
let browser;
let allowedOrigin;
let blockedOrigin;

beforeAll(async () => {
  // Both static origins come up FIRST, because their ports are ephemeral and
  // the allowlist has to name one of them before server/index.js is imported
  // (it reads process.env at import time).
  allowedOrigin = await startStaticOrigin();
  blockedOrigin = await startStaticOrigin();

  app = await startApp({
    answer: PLAIN_ANSWER,
    env: { CORS_ALLOWED_ORIGINS: allowedOrigin.origin },
  });
  browser = await launchChromium();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await app?.close();
  await allowedOrigin?.close();
  await blockedOrigin?.close();
});

async function openPage(url) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.goto(url, { waitUntil: 'load' });
  return { page, context, errors };
}

/** Runs a full council question and waits for the winner + matrix. */
async function ask(page, question) {
  await page.fill('#input', question);
  await page.click('#send');
  await page.waitForSelector('.msg.bot', { timeout: 45_000 });
  await page.waitForSelector('details.ranking', { timeout: 45_000 });
}

describe('(a) served by the app itself — same origin', () => {
  let page;
  let context;
  let errors;

  beforeAll(async () => {
    ({ page, context, errors } = await openPage(`${app.base}/embed.html`));
  });
  afterAll(() => context?.close());

  it('defaults its backend to its own origin and connects with no configuration', async () => {
    await page.waitForSelector('#dot.ok', { timeout: 20_000 });
    expect(await page.inputValue('#api-base')).toBe(app.base);
    expect(await page.textContent('#status')).toContain('agents ready');
  });

  it('runs a full council: splash, per-agent chips, winner, scoring matrix', async () => {
    // The splash and its chips are the signature, and they are TRANSIENT —
    // against a stub router the whole run lands in well under a second, so
    // polling for `.splash` races the result that removes it. Record the live
    // sequence with a MutationObserver instead, then assert on the recording.
    await page.evaluate(() => {
      window.__splashLog = { statuses: [], chips: [], sawSplash: false, sawSpinner: false };
      new MutationObserver(() => {
        const splash = document.querySelector('.splash');
        if (!splash) return;
        window.__splashLog.sawSplash = true;
        if (splash.querySelector('.spinner')) window.__splashLog.sawSpinner = true;
        const txt = splash.querySelector('.txt')?.textContent;
        const log = window.__splashLog.statuses;
        if (txt && log[log.length - 1] !== txt) log.push(txt);
        for (const chip of splash.querySelectorAll('.agent-chip')) {
          if (!window.__splashLog.chips.includes(chip.textContent)) {
            window.__splashLog.chips.push(chip.textContent);
          }
        }
      }).observe(document.getElementById('thread'), { childList: true, subtree: true, characterData: true });
    });

    await page.fill('#input', 'What is the capital of France?');
    await page.click('#send');

    await page.waitForSelector('.msg.bot', { timeout: 45_000 });
    expect(await page.textContent('.msg.bot')).toContain('Paris');

    const splashLog = await page.evaluate(() => window.__splashLog);
    expect(splashLog.sawSplash).toBe(true);
    expect(splashLog.sawSpinner).toBe(true);
    // It narrates the run — never a bare spinner.
    expect(splashLog.statuses.length).toBeGreaterThan(1);
    expect(splashLog.statuses[0]).toBe('Waking the council…');
    expect(splashLog.statuses.join(' | ')).toMatch(/Consulting our \d+ agents/);
    // The tail of the sequence ("Ranking responses anonymously…", "Here we
    // go.") is deliberately NOT asserted: against a stub router those arrive
    // in the same tick as `result`, which removes the splash before the
    // observer's microtask runs. Asserting them would be asserting a race.
    // One chip per agent, each naming the agent and whether it answered.
    expect(splashLog.chips.length).toBeGreaterThan(0);
    for (const chip of splashLog.chips) expect(chip).toMatch(/^Agent \d+ [✓✗]$/);

    await page.waitForSelector('details.ranking', { timeout: 45_000 });
    const summary = await page.textContent('details.ranking summary');
    expect(summary).toMatch(/Scoring matrix — \d+\/\d+ agents responded/);

    await page.click('details.ranking summary');
    const headers = await page.$$eval('details.ranking thead th', (ths) => ths.map((t) => t.textContent));
    expect(headers[0]).toBe('Rank');
    expect(headers[1]).toBe('Agent');
    expect(headers[headers.length - 1]).toBe('Total');
    // One criterion column at minimum, and one winner row.
    expect(headers.length).toBeGreaterThan(3);
    expect(await page.$$eval('details.ranking tr.winner', (rows) => rows.length)).toBe(1);
  });

  it('produced no uncaught page errors', () => {
    expect(errors).toEqual([]);
  });
});

describe('(c) hosted on another origin', () => {
  it('works end to end when the origin is in CORS_ALLOWED_ORIGINS', async () => {
    const { page, context } = await openPage(`${allowedOrigin.origin}/?api=${encodeURIComponent(app.base)}`);
    await page.waitForSelector('#dot.ok', { timeout: 20_000 });
    await ask(page, 'What is the capital of France?');
    expect(await page.textContent('.msg.bot')).toContain('Paris');
    expect(await page.textContent('details.ranking summary')).toContain('Scoring matrix');
    await context.close();
  });

  it('says CORS — not "failed" — when the origin is NOT allowed', async () => {
    const { page, context } = await openPage(`${blockedOrigin.origin}/?api=${encodeURIComponent(app.base)}`);
    await page.waitForSelector('.msg.error', { timeout: 20_000 });
    const text = await page.textContent('.msg.error');
    // The whole point of the no-cors probe: it can tell a blocked origin from
    // a dead backend, and it must name the right one.
    expect(text).toContain('CORS');
    expect(text).toContain('Access-Control-Allow-Origin');
    expect(text).toContain(blockedOrigin.origin);
    expect(text).not.toContain('Could not reach');
    expect(await page.textContent('#status')).toContain('Blocked by CORS');
    await context.close();
  });

  it('says "could not reach" — not CORS — when nothing is listening', async () => {
    // Port 1 is reserved and nothing serves it, so the connection fails at the
    // socket rather than at the CORS check.
    const dead = 'http://127.0.0.1:1';
    const { page, context } = await openPage(`${allowedOrigin.origin}/?api=${encodeURIComponent(dead)}`);
    await page.waitForSelector('.msg.error', { timeout: 20_000 });
    const text = await page.textContent('.msg.error');
    expect(text).toContain('Could not reach');
    expect(text).not.toContain('CORS');
    await context.close();
  });
});

describe('backend URL validation', () => {
  let page;
  let context;
  beforeAll(async () => {
    ({ page, context } = await openPage(`${app.base}/embed.html`));
  });
  afterAll(() => context?.close());

  it('accepts https and loopback http, keeping only the origin', async () => {
    const results = await page.evaluate(() => [
      window.YanaEmbed.normalizeBase('https://yanny-chatbot.fly.dev/embed.html?x=1'),
      window.YanaEmbed.normalizeBase('http://localhost:4000'),
      window.YanaEmbed.normalizeBase('  https://a.example  '),
    ]);
    expect(results[0]).toEqual({ ok: true, base: 'https://yanny-chatbot.fly.dev' });
    expect(results[1]).toEqual({ ok: true, base: 'http://localhost:4000' });
    expect(results[2]).toEqual({ ok: true, base: 'https://a.example' });
  });

  it('rejects plaintext http off loopback, credentials, junk and odd schemes', async () => {
    const results = await page.evaluate(() => [
      'http://example.com',
      'https://user:pw@example.com',
      'javascript:alert(1)',
      'example.com',
      '',
    ].map((v) => window.YanaEmbed.normalizeBase(v).ok));
    expect(results).toEqual([false, false, false, false, false]);
  });
});

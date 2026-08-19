/* Drive the real front end against tools/stub-server.mjs and screenshot every
 * mode, both themes, desktop and mobile — including the mid-run states that
 * only exist while a council is in flight.
 *
 *   node tools/stub-server.mjs &
 *   node tools/shots.mjs
 *
 * Output: screenshots/<theme>/<viewport>/<state>.png
 */
import { chromium } from 'playwright';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(__dirname, '..', 'screenshots');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:4173';

const VIEWPORTS = {
  desktop: { width: 1280, height: 900 },
  mobile: { width: 390, height: 844 }, // iPhone 14
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shot(page, theme, vp, name) {
  const dir = path.join(OUT, theme, vp);
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: false });
}

/** Type a question and send it, then wait for the run to settle. */
async function ask(page, text, { wait = 2500 } = {}) {
  await page.fill('#input', text);
  await page.click('#composer button[type="submit"]');
  await sleep(wait);
}

async function run(browser, theme, vpName) {
  const context = await browser.newContext({
    viewport: VIEWPORTS[vpName],
    deviceScaleFactor: 2,
    colorScheme: theme === 'light' ? 'light' : 'dark',
  });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') console.log(`  [console] ${m.text()}`); });
  page.on('pageerror', (e) => console.log(`  [pageerror] ${e.message}`));

  // Pin the theme explicitly so the shot matches its folder regardless of the
  // emulated OS preference — this is exactly the localStorage the picker writes.
  await context.addInitScript(
    (t) => { try { localStorage.setItem('yana.theme', t); } catch (e) {} },
    theme,
  );

  await page.goto(BASE, { waitUntil: 'networkidle' });
  await sleep(400);
  await shot(page, theme, vpName, '01-empty-chat');

  // --- settings dialog ----------------------------------------------------
  await page.click('#settings-open');
  await sleep(300);
  await shot(page, theme, vpName, '02-settings');
  await page.keyboard.press('Escape');
  await sleep(250);

  // --- workspaces panel ---------------------------------------------------
  await page.click('#ws-panel > summary');
  await sleep(400);
  await shot(page, theme, vpName, '03-workspaces');
  await page.click('#ws-panel > summary');
  await sleep(200);

  // --- mid-run: agents landing, splash still spinning ---------------------
  await page.route('**/api/chat', (route) =>
    route.continue({ url: `${BASE}/api/chat?stage=agents` }));
  await ask(page, 'Does the sweep animation read as progress?', { wait: 1200 });
  await shot(page, theme, vpName, '04-mid-run-agents');
  await page.unroute('**/api/chat');
  await page.reload({ waitUntil: 'networkidle' });
  await sleep(400);

  // --- plain council answer + scoring matrix ------------------------------
  await page.click('#web-toggle');
  await ask(page, 'Evaluate $\\int_0^1 2x/(x^2+1)\\,dx$ and show your working.');
  await page.evaluate(() => {
    document.querySelectorAll('details.ranking').forEach((d) => { d.open = true; });
  });
  await sleep(300);
  await page.evaluate(() => { const t = document.getElementById('thread'); t.scrollTop = t.scrollHeight; });
  await shot(page, theme, vpName, '05-chat-matrix-sources');

  // --- code mode ----------------------------------------------------------
  await page.reload({ waitUntil: 'networkidle' });
  await sleep(300);
  await page.check('#code-mode');
  await page.selectOption('#code-language', 'python');
  await sleep(200);
  await shot(page, theme, vpName, '06-code-composer');
  await ask(page, 'A tokenizer and its tests.');
  await page.evaluate(() => { const t = document.getElementById('thread'); t.scrollTop = t.scrollHeight; });
  await sleep(400);
  await shot(page, theme, vpName, '07-code-result');

  // --- notes + screening together (the flagged combination) ---------------
  await page.reload({ waitUntil: 'networkidle' });
  await sleep(300);
  await page.check('#notes-mode');
  await page.check('#screen');
  await sleep(200);
  await shot(page, theme, vpName, '08-notes-composer');
  await ask(page, 'Notes on integration by substitution.');
  await page.evaluate(() => {
    document.querySelectorAll('details.ranking').forEach((d) => { d.open = true; });
  });
  await sleep(300);
  await shot(page, theme, vpName, '09-notes-plus-screening-top');
  await page.evaluate(() => { const t = document.getElementById('thread'); t.scrollTop = t.scrollHeight; });
  await sleep(300);
  await shot(page, theme, vpName, '10-notes-plus-screening-bottom');

  // --- rewrite mode -------------------------------------------------------
  await page.reload({ waitUntil: 'networkidle' });
  await sleep(300);
  await page.click('#mode-rewrite');
  await sleep(200);
  await shot(page, theme, vpName, '11-rewrite-composer');
  await ask(page, 'In today\'s fast-paced world, it is not just important, it is essential.');
  await page.evaluate(() => { const t = document.getElementById('thread'); t.scrollTop = t.scrollHeight; });
  await sleep(300);
  await shot(page, theme, vpName, '12-rewrite-report');

  // --- image mode ---------------------------------------------------------
  await page.reload({ waitUntil: 'networkidle' });
  await sleep(300);
  await page.click('#mode-image');
  await sleep(200);
  await shot(page, theme, vpName, '13-image-composer');
  await ask(page, 'A neon red council of robots.', { wait: 1200 });
  await shot(page, theme, vpName, '14-image-result');

  // --- error state --------------------------------------------------------
  await page.reload({ waitUntil: 'networkidle' });
  await sleep(300);
  await page.route('**/api/chat', (route) =>
    route.fulfill({
      status: 429,
      contentType: 'application/json',
      headers: { 'Retry-After': '30' },
      body: JSON.stringify({ error: 'rate_limited', message: 'Too many questions at once.' }),
    }));
  await ask(page, 'What does a rate-limited run look like?', { wait: 900 });
  await page.evaluate(() => {
    // The attachment error bars are only reachable from a real file pick.
    const e = document.getElementById('attach-error');
    e.textContent = 'screenshot.heic is not a supported image (image/png, image/jpeg, image/webp, image/gif).';
    e.hidden = false;
  });
  await sleep(300);
  await shot(page, theme, vpName, '15-errors');

  await context.close();
}

const browser = await chromium.launch();
for (const theme of ['dark', 'light']) {
  for (const vp of ['desktop', 'mobile']) {
    console.log(`→ ${theme} / ${vp}`);
    await run(browser, theme, vp);
  }
}
await browser.close();
console.log(`screenshots written to ${OUT}`);

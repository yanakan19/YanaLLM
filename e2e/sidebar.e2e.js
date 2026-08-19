// The conversation sidebar, driven in a real browser against the real server
// and the stub router (see harness.js). Nothing here is mocked in the page:
// this is public/sidebar.js talking to /api/conversations for real.
//
// Runs from `npm run test:e2e` only.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApp, launchChromium, PLAIN_ANSWER } from './harness.js';

let app;
let browser;
let context;
let page;
const consoleErrors = [];

beforeAll(async () => {
  app = await startApp({ answer: PLAIN_ANSWER });
  browser = await launchChromium();
});

afterAll(async () => {
  await context?.close();
  await browser?.close();
  await app?.close();
});

async function open({ width = 1200, height = 800 } = {}) {
  await context?.close();
  consoleErrors.length = 0;
  context = await browser.newContext({ viewport: { width, height } });
  page = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(String(err)));
  await page.goto(`${app.base}/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.thread .msg');
  return page;
}

/** Sends one question and waits for the council's answer to land. */
async function ask(text) {
  const before = await page.locator('.msg.bot').count();
  await page.fill('#input', text);
  await page.click('#composer button[type="submit"]');
  await page.waitForFunction((n) => document.querySelectorAll('.msg.bot').length > n, before, { timeout: 30_000 });
}

describe('the sidebar', () => {
  it('starts empty and creates a conversation on the FIRST send, auto-titled', async () => {
    await open();
    expect(await page.textContent('#conv-list')).toContain('No conversations yet');

    await ask('What is the capital of France?');
    await page.waitForSelector('.conv-item');
    expect(await page.textContent('.conv-item .conv-title')).toContain('What is the capital of France?');
    expect(consoleErrors).toEqual([]);
  });

  it('keeps the thread when a conversation is selected again, winners and all', async () => {
    await open();
    await ask('first question here');
    await ask('second question here');

    // New chat clears the thread but does NOT create an empty row.
    const rows = await page.locator('.conv-item').count();
    await page.click('#conv-new');
    await page.waitForFunction(() => document.querySelectorAll('.thread .msg').length === 0);
    expect(await page.locator('.conv-item').count()).toBe(rows);

    // Selecting repaints the stored conversation.
    await page.click('.conv-item .conv-open');
    await page.waitForSelector('.thread .msg');
    const text = await page.textContent('.thread');
    expect(text).toContain('first question here');
    expect(text).toContain('second question here');
    expect(text).toContain('Paris');
  });

  it('renames and deletes from the row actions', async () => {
    await open();
    await ask('a question to rename');
    await page.waitForSelector('.conv-item');

    page.once('dialog', (d) => d.accept('Renamed by the test'));
    await page.click('.conv-item .conv-action[aria-label="Rename"]');
    await page.waitForFunction(() =>
      document.querySelector('.conv-item .conv-title')?.textContent.includes('Renamed by the test'),
    );

    page.once('dialog', (d) => d.accept());
    await page.click('.conv-item .conv-action[aria-label="Delete"]');
    // Earlier cases in this file share the server, so assert the ROW is gone
    // rather than that the list is empty.
    await page.waitForFunction(
      () => !document.querySelector('#conv-list').textContent.includes('Renamed by the test'),
    );
    expect(consoleErrors).toEqual([]);
  });

  it('exports the conversation as a real Markdown download', async () => {
    await open();
    await ask('export me please');
    await page.waitForSelector('.conv-item');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('.conv-item .conv-action-md'),
    ]);
    expect(download.suggestedFilename()).toMatch(/\.md$/);
  });

  it('opens the ONE settings dialog and a real usage view from the ⋯ menu', async () => {
    await open();
    await ask('something to count');

    await page.click('#account-menu-button');
    await page.click('#account-settings');
    expect(await page.evaluate(() => document.getElementById('settings-dialog').open)).toBe(true);
    // It is the existing dialog, not a second settings system.
    expect(await page.locator('#settings-dialog input[name="theme-choice"]').count()).toBe(3);
    await page.keyboard.press('Escape');

    await page.click('#account-menu-button');
    await page.click('#account-usage');
    await page.waitForFunction(() => document.querySelector('#usage-body .usage-table'));
    const usage = await page.textContent('#usage-body');
    expect(usage).toContain('Council runs');
    // The honest boundary is on the page, not a made-up quota gauge.
    expect(usage).toMatch(/cannot see/i);
    expect(consoleErrors).toEqual([]);
  });

  it('collapses to a drawer on a phone without breaking the composer', async () => {
    await open({ width: 390, height: 780 });
    const hidden = await page.evaluate(() => {
      const el = document.getElementById('sidebar');
      return el.getBoundingClientRect().right <= 0;
    });
    expect(hidden).toBe(true);
    // The composer is still on screen — this layout was only recently made to
    // work on a phone and must not regress.
    const composerVisible = await page.evaluate(() => {
      const box = document.getElementById('composer').getBoundingClientRect();
      return box.bottom <= window.innerHeight + 1 && box.width > 0;
    });
    expect(composerVisible).toBe(true);

    await page.click('#sidebar-toggle');
    await page.waitForFunction(() => document.getElementById('sidebar').getBoundingClientRect().left >= 0);
    // Away from the drawer itself: the scrim spans the viewport and sits
    // UNDER the open sidebar, so a centre click would land on the list.
    await page.click('#sidebar-scrim', { position: { x: 360, y: 400 } });
    await page.waitForFunction(() => document.getElementById('sidebar').getBoundingClientRect().right <= 0);
    expect(consoleErrors).toEqual([]);
  });
});

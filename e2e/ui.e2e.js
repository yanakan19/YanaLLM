// The first test that has ever opened this app's front end in a browser.
//
// Eight features' worth of UI, a MODE_CONFIG affordance table and a merged
// handleEvent renderer had never been executed anywhere until this file. It
// drives the REAL public/app.js against the REAL server (see harness.js), so
// what it asserts is what a user sees.
//
// Runs from `npm run test:e2e` only.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApp, launchChromium, NOTES_ANSWER } from './harness.js';

let app;
let browser;
let context;
let page;
const consoleErrors = [];

beforeAll(async () => {
  app = await startApp({ answer: NOTES_ANSWER });
  browser = await launchChromium();
});

afterAll(async () => {
  await context?.close();
  await browser?.close();
  await app?.close();
});

async function open() {
  await context?.close();
  consoleErrors.length = 0;
  context = await browser.newContext();
  page = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(String(err)));
  await page.goto(`${app.base}/`, { waitUntil: 'networkidle' });
  // The boot message only appears once /api/config has been applied, which is
  // also when setMode has re-run with the server's real capabilities.
  await page.waitForSelector('.thread .msg');
  return page;
}

/** What MODE_CONFIG claims, transcribed from public/app.js. */
const MODE_CONFIG = {
  chat: { controlsRow: true, code: true, notes: true, screen: 'user', web: true, imageAttach: true, docAttach: true },
  image: { controlsRow: false, code: false, notes: false, screen: 'off', web: false, imageAttach: false, docAttach: true },
  rewrite: { controlsRow: true, code: false, notes: false, screen: 'forced', web: false, imageAttach: false, docAttach: true },
};

async function affordances() {
  return page.evaluate(() => {
    // REAL visibility, not the `hidden` attribute: the attribute is what the
    // code sets, the rendered box is what the user gets, and the two came
    // apart in this app (see the [hidden] rule in style.css).
    const vis = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      return el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none';
    };
    return {
      controlsRow: vis('.code-controls'),
      code: vis('#code-mode'),
      notes: vis('#notes-mode'),
      screenVisible: vis('#screen-toggle'),
      screenChecked: document.querySelector('#screen')?.checked,
      screenDisabled: document.querySelector('#screen')?.disabled,
      web: vis('#web-toggle'),
      imageAttach: vis('#attach'),
      docAttach: vis('#attach-button'),
      codeLanguageDisabled: document.querySelector('#code-language')?.disabled,
      notesFormatDisabled: document.querySelector('#notes-format')?.disabled,
      placeholder: document.querySelector('#input')?.placeholder,
    };
  });
}

describe('the page loads at all', () => {
  it('boots without a console error and greets the user', async () => {
    await open();
    const first = await page.textContent('.thread .msg');
    expect(first).toMatch(/Council of \d+ agents is ready|FreeLLMAPI is not configured/);
    expect(consoleErrors).toEqual([]);
  });

  it('vendored KaTeX and Prism actually load from this origin', async () => {
    await open();
    const loaded = await page.evaluate(() => ({
      katex: typeof window.katex,
      prism: typeof window.Prism?.highlight,
      code: typeof window.CouncilCode?.renderCodeResult,
    }));
    expect(loaded.katex).toBe('object');
    expect(loaded.prism).toBe('function');
    expect(loaded.code).toBe('function');
  });
});

describe('MODE_CONFIG matches what is actually on screen', () => {
  it('chat mode shows the full control row', async () => {
    await open();
    const a = await affordances();
    const cfg = MODE_CONFIG.chat;
    expect(a.controlsRow).toBe(cfg.controlsRow);
    expect(a.notes).toBe(cfg.notes);
    expect(a.web).toBe(cfg.web);
    expect(a.imageAttach).toBe(cfg.imageAttach);
    expect(a.docAttach).toBe(cfg.docAttach);
    expect(a.screenVisible).toBe(true);
    expect(a.screenDisabled).toBe(false);
  });

  it('image mode hides the council-only affordances', async () => {
    await open();
    await page.click('#mode-image');
    const a = await affordances();
    const cfg = MODE_CONFIG.image;
    expect(a.controlsRow).toBe(cfg.controlsRow);
    expect(a.screenVisible).toBe(false);
    expect(a.web).toBe(false);
    expect(a.imageAttach).toBe(cfg.imageAttach);
    expect(a.docAttach).toBe(cfg.docAttach);
  });

  it('rewrite mode forces screening on, shown and disabled', async () => {
    await open();
    await page.click('#mode-rewrite');
    const a = await affordances();
    expect(a.controlsRow).toBe(true);
    expect(a.screenVisible).toBe(true);
    expect(a.screenChecked).toBe(true);
    expect(a.screenDisabled).toBe(true);
    expect(a.web).toBe(false);
    expect(a.notes).toBe(false);
  });

  it('leaving rewrite restores the user\'s own screening choice', async () => {
    await open();
    expect((await affordances()).screenChecked).toBe(false);
    await page.click('#mode-rewrite');
    expect((await affordances()).screenChecked).toBe(true);
    await page.click('#mode-chat');
    const a = await affordances();
    expect(a.screenChecked).toBe(false);
    expect(a.screenDisabled).toBe(false);
  });

  it('code sub-mode enables its language picker and unticks notes', async () => {
    await open();
    await page.check('#notes-mode');
    expect((await affordances()).notesFormatDisabled).toBe(false);
    await page.check('#code-mode');
    const a = await affordances();
    expect(a.codeLanguageDisabled).toBe(false);
    expect(await page.isChecked('#notes-mode')).toBe(false);
    expect(a.notesFormatDisabled).toBe(true);
  });

  it('a sub-mode ticked in chat cannot leak into image mode', async () => {
    await open();
    await page.check('#code-mode');
    await page.click('#mode-image');
    const a = await affordances();
    expect(a.controlsRow).toBe(false);
    // The tick survives (deliberate — see setMode), but the row is gone, so
    // nothing about code mode can reach the wire from here.
    await page.click('#mode-chat');
    expect(await page.isChecked('#code-mode')).toBe(true);
  });
});

describe('staged images across a mode switch', () => {
  // A 1x1 PNG, small enough that the client-side downscaler leaves it alone.
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );

  async function stageImage() {
    await page.setInputFiles('#file-input', { name: 'dot.png', mimeType: 'image/png', buffer: PNG });
    await page.waitForSelector('#attachments .thumb');
  }

  it('shows a thumbnail when an image is staged in chat mode', async () => {
    await open();
    await stageImage();
    expect(await page.isHidden('#attachments')).toBe(false);
  });

  // REGRESSION (bug found here): setMode hid the bar on the way into image
  // mode and had no branch that ever showed it again, so an image staged in
  // chat came back invisible — and was still attached to the next question.
  it('a staged image comes back into view when chat mode does', async () => {
    await open();
    await stageImage();
    await page.click('#mode-image');
    expect(await page.isHidden('#attachments')).toBe(true);
    await page.click('#mode-chat');
    expect(await page.isVisible('#attachments')).toBe(true);
    expect(await page.$$eval('#attachments .thumb', (e) => e.length)).toBe(1);

    const sent = page.waitForRequest((req) => req.url().endsWith('/api/chat') && req.method() === 'POST');
    await page.fill('#input', 'what is this');
    await page.click('#composer button[type=submit]');
    const body = JSON.parse((await sent).postData());
    expect(body.images?.length).toBe(1);
  });
});

describe('controls during a run', () => {
  // REGRESSION (bug found here): setBusy locked the mode buttons and the
  // composer but not the checkboxes that decide what the in-flight request
  // meant, so "Notes" could be unticked mid-run.
  it('locks the sub-mode toggles while the council is running', async () => {
    await open();
    // Hold the request open so "while it is running" is a real window.
    await page.route('**/api/chat', async (route) => {
      await new Promise((r) => setTimeout(r, 3000));
      await route.continue();
    });
    await page.fill('#input', 'hello');
    await page.click('#composer button[type=submit]');
    await page.waitForSelector('.splash', { state: 'attached' });
    const state = await page.evaluate(() => ({
      modeButton: document.querySelector('#mode-image').disabled,
      code: document.querySelector('#code-mode').disabled,
      notes: document.querySelector('#notes-mode').disabled,
      web: document.querySelector('#web').disabled,
      screen: document.querySelector('#screen').disabled,
    }));
    expect(state.modeButton).toBe(true);
    expect([state.code, state.notes, state.web, state.screen]).toEqual([true, true, true, true]);
  });
});

describe('a real round trip through /api/chat', () => {
  it('renders notes AND the screening card together', async () => {
    await open();
    await page.check('#notes-mode');
    await page.check('#screen');
    await page.fill('#input', 'Make notes on photosynthesis');
    await page.click('#composer button[type=submit]');

    await page.waitForSelector('.notes-result', { timeout: 45_000 });

    const notes = await page.textContent('.notes-result');
    expect(notes).toMatch(/Photosynthesis/);
    expect(notes).toMatch(/all required sections present/);

    // The download buttons the notes renderer promises.
    const downloads = await page.$$eval('.notes-result .tex-download', (els) => els.map((e) => e.textContent));
    expect(downloads.length).toBeGreaterThan(0);

    // The screening card must ALSO be present — this is the combination the
    // merge left untested.
    const screening = await page.$('#thread details.screening');
    expect(screening, 'screening card missing next to a notes result').not.toBeNull();
    expect(await screening.textContent()).toMatch(/human-writing confidence/);

    // …and the scoring matrix below both. Three elements, in order:
    // notes body, screening card, ranking table.
    const order = await page.$$eval('#thread > *', (els) =>
      els.map((e) => e.className).filter((c) => /notes-result|screening|ranking/.test(c)),
    );
    expect(order.filter((c) => c.includes('notes-result')).length).toBe(1);
    expect(order.filter((c) => c.includes('screening')).length).toBe(1);
    // The plain scoring matrix is `ranking` with no second class.
    expect(order.some((c) => c.trim() === 'ranking')).toBe(true);
    expect(consoleErrors).toEqual([]);
  });

  it('shows the agent chips while the council runs', async () => {
    await open();
    await page.fill('#input', 'hello');
    await page.click('#composer button[type=submit]');
    await page.waitForSelector('.agent-chip', { timeout: 45_000 });
    const chips = await page.$$('.agent-chip');
    expect(chips.length).toBeGreaterThan(0);
  });
});

describe('document attachment', () => {
  it('uploads a file, shows a chip, and sends its id', async () => {
    await open();
    await page.setInputFiles('#doc-file-input', {
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('The mitochondrion is the powerhouse of the cell.'),
    });
    await page.waitForSelector('.file-chip', { timeout: 20_000 });
    const chip = await page.textContent('.file-chip');
    expect(chip).toMatch(/notes\.txt/);

    const sent = page.waitForRequest(
      (req) => req.url().endsWith('/api/chat') && req.method() === 'POST',
    );
    await page.fill('#input', 'summarise the attachment');
    await page.click('#composer button[type=submit]');
    const body = JSON.parse((await sent).postData());
    expect(Array.isArray(body.uploadIds)).toBe(true);
    expect(body.uploadIds.length).toBe(1);
  });
});

describe('the web toggle', () => {
  it('sends web: true only when ticked', async () => {
    await open();
    await page.check('#web');
    const sent = page.waitForRequest((req) => req.url().endsWith('/api/chat') && req.method() === 'POST');
    await page.fill('#input', 'what happened today');
    await page.click('#composer button[type=submit]');
    const body = JSON.parse((await sent).postData());
    expect(body.web).toBe(true);
    expect(body).not.toHaveProperty('browser');
  });
});

// ---------------------------------------------------------------------------
// SEAM (feat/synth): judge synthesis + fast mode.
// ---------------------------------------------------------------------------

describe('the synthesis toggle', () => {
  it('is offered in council modes and sends synthesize: true only when ticked', async () => {
    await open();
    expect(await page.isVisible('#synth-toggle')).toBe(true);

    let sent = page.waitForRequest((req) => req.url().endsWith('/api/chat') && req.method() === 'POST');
    await page.fill('#input', 'unticked question');
    await page.click('#composer button[type=submit]');
    // Off by default: the key must be absent, not `false`.
    expect(JSON.parse((await sent).postData())).not.toHaveProperty('synthesize');

    await open();
    await page.check('#synthesize');
    sent = page.waitForRequest((req) => req.url().endsWith('/api/chat') && req.method() === 'POST');
    await page.fill('#input', 'ticked question');
    await page.click('#composer button[type=submit]');
    expect(JSON.parse((await sent).postData()).synthesize).toBe(true);
  });

  it('renders a synthesis card the user can inspect', async () => {
    await open();
    await page.check('#synthesize');
    await page.fill('#input', 'what is the capital of France');
    await page.click('#composer button[type=submit]');
    await page.waitForSelector('.synthesis', { timeout: 30_000 });
    const text = await page.textContent('.synthesis');
    // Every panel model and the judge return the SAME stubbed answer, so the
    // synthesised answer necessarily ties the winner and is kept — which is
    // exactly the tie case, and it must say so rather than staying silent.
    expect(text).toMatch(/Synthesis|Synthesised/i);
    expect(text).toMatch(/Judge model:/);
    expect(consoleErrors).toEqual([]);
  });
});

describe('fast mode', () => {
  it('hides the council-only affordances', async () => {
    await open();
    await page.click('#mode-fast');
    const a = await affordances();
    // No panel to screen, and nothing to synthesise from.
    expect(a.screenVisible).toBe(false);
    expect(await page.isVisible('#synth-toggle')).toBe(false);
    expect(a.code).toBe(false);
    expect(a.notes).toBe(false);
    // Context still applies, so attachments and web stay.
    expect(a.web).toBe(true);
    expect(a.docAttach).toBe(true);
    expect(a.imageAttach).toBe(true);
  });

  it('sends mode: "fast" and never a flag the server would reject', async () => {
    await open();
    // Tick screening in chat mode first, then switch — the flag must not leak.
    await page.check('#screen');
    await page.click('#mode-fast');
    const sent = page.waitForRequest((req) => req.url().endsWith('/api/chat') && req.method() === 'POST');
    await page.fill('#input', 'quick question');
    await page.click('#composer button[type=submit]');
    const body = JSON.parse((await sent).postData());
    expect(body.mode).toBe('fast');
    expect(body).not.toHaveProperty('screen');
    expect(body).not.toHaveProperty('synthesize');
  });

  it('shows an answer and NO scoring matrix', async () => {
    await open();
    await page.click('#mode-fast');
    await page.fill('#input', 'what is the capital of France');
    await page.click('#composer button[type=submit]');
    // The fast-mode note renders last, so waiting for it means the whole
    // result event has been handled.
    await page.waitForFunction(() => document.body.textContent.includes('Fast mode'), null, { timeout: 30_000 });
    // The answer itself is on screen (the stub's scripted text).
    expect(await page.textContent('.thread')).toContain('Photosynthesis');
    // The matrix is the thing fast mode must never show.
    expect(await page.$('.ranking:not(.provenance):not(.synthesis)')).toBeNull();
    expect(consoleErrors).toEqual([]);
  });
});

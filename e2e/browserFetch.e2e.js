// Live Chromium exercise of the browser transport: a JS-rendered fixture page
// that the fetch path genuinely cannot read, plus an in-page attempt to reach
// cloud instance metadata that the guards must refuse.
//
// Runs from `npm run test:e2e` only.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';

import { fetchUrlWithBrowser, closeBrowser } from '../server/browserFetch.js';
import { fetchUrl, gatherWebContext } from '../server/webRetrieval.js';

let fixture;
let base;
let exempt;

beforeAll(async () => {
  fixture = http.createServer((req, res) => {
    if (req.url.startsWith('/spa')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<!doctype html><html><head><title>Loading…</title></head>
        <body><div id="root"></div>
        <script>
          setTimeout(() => {
            document.title = 'Quarterly Report';
            document.getElementById('root').innerHTML =
              '<h1>Quarterly Report</h1><p>Revenue rose to 4.2 million in the third quarter.</p>';
          }, 50);
        </script></body></html>`);
    }
    if (req.url.startsWith('/ssrf')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<!doctype html><html><head><title>SSRF probe</title></head>
        <body><p id="out">probe pending</p>
        <script>
          fetch('http://169.254.169.254/latest/meta-data/')
            .then((r) => r.text())
            .then((t) => { document.getElementById('out').textContent = 'LEAKED ' + t; })
            .catch((e) => { document.getElementById('out').textContent = 'refused'; });
        </script></body></html>`);
    }
    if (req.url.startsWith('/download')) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="payload.bin"',
      });
      return res.end('binary');
    }
    res.writeHead(404).end('nope');
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  const port = fixture.address().port;
  base = `http://127.0.0.1:${port}`;
  exempt = [`127.0.0.1:${port}`];
});

afterAll(async () => {
  await closeBrowser();
  await new Promise((resolve) => fixture.close(resolve));
});

describe('the browser transport reads what the fetch path cannot', () => {
  it('the fetch path finds nothing on a JS-rendered page', async () => {
    const res = await fetchUrl(`${base}/spa`, { allowPrivateAddresses: exempt });
    // Either it extracts nothing at all, or nothing that mentions the content.
    if (res.ok) expect(res.text).not.toMatch(/Revenue rose/);
    else expect(res.errorCode).toBe('empty_extraction');
  });

  it('the browser transport reads the rendered content', async () => {
    const res = await fetchUrlWithBrowser(`${base}/spa`, { allowPrivateAddresses: exempt });
    expect(res.ok, res.reason).toBe(true);
    expect(res.transport).toBe('browser');
    expect(res.text).toMatch(/Revenue rose to 4\.2 million/);
    expect(res.title).toBe('Quarterly Report');
    expect(res.bytes).toBeGreaterThan(0);
  });

  it('gatherWebContext escalates to it only when it needs to', async () => {
    const res = await gatherWebContext({
      message: `read ${base}/spa`,
      renderJs: true,
      allowPrivateAddresses: exempt,
      browserOptions: { allowPrivateAddresses: exempt },
    });
    expect(res.ok).toBe(true);
    expect(res.extraContext).toMatch(/Revenue rose to 4\.2 million/);
  });
});

describe('the guards hold with a real browser in front of them', () => {
  it('refuses an entry URL the SSRF policy rejects, without launching anything', async () => {
    const res = await fetchUrlWithBrowser('http://169.254.169.254/latest/meta-data/');
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('blocked_address');
  });

  it('refuses a sub-resource fetch to cloud instance metadata', async () => {
    const res = await fetchUrlWithBrowser(`${base}/ssrf`, { allowPrivateAddresses: exempt, settleMs: 3000 });
    expect(res.ok, res.reason).toBe(true);
    expect(res.text).not.toMatch(/LEAKED/);
    expect(res.text).toMatch(/refused/);
  });

  it('refuses a non-http scheme', async () => {
    const res = await fetchUrlWithBrowser('file:///etc/passwd');
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('blocked_scheme');
  });

  it('does not turn a download into a page', async () => {
    const res = await fetchUrlWithBrowser(`${base}/download`, { allowPrivateAddresses: exempt });
    // Chromium treats it as a download, which is cancelled — so there is no
    // document to read, and the transport says so rather than inventing text.
    expect(res.ok).toBe(false);
  });
});

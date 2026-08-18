// Everything here runs against fixture servers on ephemeral ports — the same
// pattern endpoints.test.js / health.test.js use. Nothing in this file talks
// to the real internet, deliberately: the SSRF guards must be provable
// offline, and a test that depends on DuckDuckGo being in a good mood is not
// a test.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:http';
import zlib from 'node:zlib';

import {
  classifyAddress,
  isBlockedAddress,
  checkUrlAllowed,
  resetRouterIdentityCache,
  fetchUrl,
  extractReadableText,
  decodeEntities,
  truncateWithMarker,
  buildContextBlock,
  extractUrls,
  parseDuckDuckGoHtml,
  resolveSearchProvider,
  webSearch,
  gatherWebContext,
  WEB_SYSTEM_PROMPT,
} from '../server/webRetrieval.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  resetRouterIdentityCache();
  // A router host that does not resolve, so it cannot accidentally collide
  // with the loopback fixtures below.
  process.env.FREELLMAPI_BASE_URL = 'http://router.invalid:3001';
});

afterEach(() => {
  process.env = { ...originalEnv };
  resetRouterIdentityCache();
});

/** Boots a fixture origin on 127.0.0.1 and hands back its base URL. */
async function withFixture(handler, fn) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  // Exempt ONLY this fixture from the private-range rule, so anything the
  // fixture redirects to is still judged on its merits.
  const allow = [`127.0.0.1:${port}`];
  try {
    return await fn({ base, port, allow });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
  }
}

const html = (body) => ({ 'Content-Type': 'text/html; charset=utf-8' });

// ---------------------------------------------------------------------------

describe('classifyAddress — every private/reserved range is refused', () => {
  const blocked = {
    'loopback v4': '127.0.0.1',
    'loopback v4, non-canonical': '127.99.42.7',
    'RFC1918 10/8': '10.0.0.1',
    'RFC1918 172.16/12 low': '172.16.0.1',
    'RFC1918 172.16/12 high': '172.31.255.254',
    'RFC1918 192.168/16': '192.168.1.1',
    'link-local / cloud metadata': '169.254.169.254',
    'link-local range': '169.254.0.1',
    'this-network 0/8': '0.0.0.0',
    'CGNAT 100.64/10': '100.64.0.1',
    'IETF protocol assignments': '192.0.0.1',
    'TEST-NET-1': '192.0.2.5',
    '6to4 relay anycast': '192.88.99.1',
    'benchmarking 198.18/15': '198.19.0.1',
    'TEST-NET-2': '198.51.100.5',
    'TEST-NET-3': '203.0.113.5',
    multicast: '239.255.255.250',
    'reserved 240/4': '240.0.0.1',
    broadcast: '255.255.255.255',
    'v6 unspecified': '::',
    'v6 loopback': '::1',
    'v6 loopback bracketed': '[::1]',
    'v6 unique local fc00::/7': 'fc00::1',
    'v6 unique local fd00': 'fd12:3456:789a::1',
    'v6 link-local fe80::/10': 'fe80::1',
    'v6 link-local with zone': 'fe80::1%eth0',
    'v6 multicast': 'ff02::1',
    'v6 documentation': '2001:db8::1',
    'NAT64': '64:ff9b::7f00:1',
    'v4-mapped loopback': '::ffff:127.0.0.1',
    'v4-mapped RFC1918': '::ffff:10.0.0.1',
    'v4-mapped metadata': '::ffff:169.254.169.254',
    'v4-compatible loopback': '::127.0.0.1',
  };

  for (const [label, ip] of Object.entries(blocked)) {
    it(`refuses ${label} (${ip})`, () => {
      expect(isBlockedAddress(ip)).toBe(true);
      expect(classifyAddress(ip)).toBeTypeOf('string');
    });
  }

  const allowed = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.255.255', '172.32.0.1', '2606:4700::1111'];
  for (const ip of allowed) {
    it(`allows the ordinary public address ${ip}`, () => {
      expect(classifyAddress(ip)).toBeNull();
    });
  }

  it('refuses garbage rather than defaulting to allow', () => {
    for (const junk of ['', 'not-an-ip', '999.1.1.1', null, undefined, '10.0.0']) {
      expect(isBlockedAddress(junk)).toBe(true);
    }
  });

  it('does not let a near-miss of a private block through', () => {
    // 172.16/12 spans 172.16–172.31 only; the neighbours must stay public.
    expect(classifyAddress('172.16.0.0')).toBeTypeOf('string');
    expect(classifyAddress('172.31.255.255')).toBeTypeOf('string');
    expect(classifyAddress('172.15.0.1')).toBeNull();
    expect(classifyAddress('172.32.0.1')).toBeNull();
  });
});

describe('checkUrlAllowed — schemes, literals, credentials, ports', () => {
  it('refuses every non-http(s) scheme', async () => {
    for (const url of [
      'file:///etc/passwd',
      'ftp://example.com/x',
      'gopher://example.com:70/1',
      'data:text/html,<b>hi</b>',
      'javascript:alert(1)',
      'ws://example.com/socket',
      'jar:http://example.com!/',
    ]) {
      const verdict = await checkUrlAllowed(url);
      expect(verdict.ok, url).toBe(false);
      expect(verdict.errorCode, url).toBe('blocked_scheme');
    }
  });

  it('refuses an unparseable URL', async () => {
    const verdict = await checkUrlAllowed('http://');
    expect(verdict.ok).toBe(false);
    expect(verdict.errorCode).toBe('invalid_url');
  });

  it('refuses literal IPs in private/reserved ranges without any DNS lookup', async () => {
    for (const url of [
      'http://127.0.0.1/',
      'http://10.1.2.3/',
      'http://172.20.0.1/',
      'http://192.168.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://[fd00::1]/',
      'http://[::ffff:127.0.0.1]/',
      'https://0.0.0.0/',
    ]) {
      const verdict = await checkUrlAllowed(url);
      expect(verdict.ok, url).toBe(false);
      expect(verdict.errorCode, url).toBe('blocked_address');
    }
  });

  it('refuses reserved local hostnames before resolving them', async () => {
    for (const url of [
      'http://localhost/',
      'http://LOCALHOST:8080/',
      'http://foo.localhost/',
      'http://printer.local/',
      'http://db.internal/',
      'http://thing.home.arpa/',
    ]) {
      const verdict = await checkUrlAllowed(url);
      expect(verdict.ok, url).toBe(false);
      expect(verdict.errorCode, url).toBe('blocked_host');
    }
  });

  it('refuses URLs carrying credentials', async () => {
    const verdict = await checkUrlAllowed('http://user:pass@example.com/');
    expect(verdict.ok).toBe(false);
    expect(verdict.errorCode).toBe('blocked_credentials');
  });

  it('refuses ports outside the allowed set, even on a public host', async () => {
    for (const url of ['http://example.com:6379/', 'http://example.com:22/', 'http://example.com:11211/']) {
      const verdict = await checkUrlAllowed(url);
      expect(verdict.ok, url).toBe(false);
      expect(verdict.errorCode, url).toBe('blocked_port');
    }
  });

  it('reports a DNS failure as such rather than allowing the fetch', async () => {
    const verdict = await checkUrlAllowed('http://this-name-does-not-exist.invalid/');
    expect(verdict.ok).toBe(false);
    expect(verdict.errorCode).toBe('dns_failure');
  });
});

describe('checkUrlAllowed — the FreeLLMAPI router itself', () => {
  it('refuses the router by hostname', async () => {
    process.env.FREELLMAPI_BASE_URL = 'https://router.example.com';
    resetRouterIdentityCache();
    const verdict = await checkUrlAllowed('https://router.example.com/v1/models');
    expect(verdict.ok).toBe(false);
    expect(verdict.errorCode).toBe('blocked_router');
  });

  it('refuses the router even when the private-range exemption is in force', async () => {
    // This is the case that matters: the router usually IS on a private
    // address, so the router rule must not be a mere subset of the range rule.
    process.env.FREELLMAPI_BASE_URL = 'http://127.0.0.1:3001';
    resetRouterIdentityCache();
    const verdict = await checkUrlAllowed('http://127.0.0.1:3001/v1/models', {
      allowPrivateAddresses: true,
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.errorCode).toBe('blocked_router');
  });

  it('refuses a different hostname that resolves to the router address', async () => {
    process.env.FREELLMAPI_BASE_URL = 'http://127.0.0.1:3001';
    resetRouterIdentityCache();
    // "localhost" resolves to the router's 127.0.0.1 — the address-level
    // check catches it even though the names differ.
    const verdict = await checkUrlAllowed('http://localhost:8080/', { allowPrivateAddresses: true });
    expect(verdict.ok).toBe(false);
    expect(verdict.errorCode).toBe('blocked_router');
  });
});

// ---------------------------------------------------------------------------

describe('fetchUrl — extraction against a fixture page', () => {
  const PAGE = `<!doctype html>
<html><head>
  <title>Fixture &amp; Friends</title>
  <style>body { color: red }</style>
  <script>var tracker = "should not appear";</script>
</head>
<body>
  <nav><a href="/">Home</a> <a href="/about">About nav junk</a></nav>
  <h1>Headline One</h1>
  <p>First paragraph with an &amp; entity and a &lt;script&gt; that is only text.</p>
  <ul><li>Alpha</li><li>Beta</li></ul>
  <p>Second     paragraph   with    sloppy whitespace.</p>
  <noscript>enable javascript</noscript>
  <footer>Footer boilerplate</footer>
</body></html>`;

  it('returns title and readable body text, dropping script/style/chrome', async () => {
    await withFixture(
      (req, res) => {
        res.writeHead(200, html());
        res.end(PAGE);
      },
      async ({ base, allow }) => {
        const result = await fetchUrl(`${base}/page`, { allowPrivateAddresses: allow });
        expect(result.ok).toBe(true);
        expect(result.title).toBe('Fixture & Friends');
        expect(result.text).toContain('Headline One');
        expect(result.text).toContain('First paragraph with an & entity');
        expect(result.text).toContain('- Alpha');
        expect(result.text).toContain('Second paragraph with sloppy whitespace.');
        // Chrome and code are gone.
        expect(result.text).not.toContain('should not appear');
        expect(result.text).not.toContain('color: red');
        expect(result.text).not.toContain('About nav junk');
        expect(result.text).not.toContain('Footer boilerplate');
        expect(result.text).not.toContain('enable javascript');
      },
    );
  });

  it('reads text/plain without running it through the HTML extractor', async () => {
    await withFixture(
      (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('a < b & c > d');
      },
      async ({ base, allow }) => {
        const result = await fetchUrl(`${base}/x.txt`, { allowPrivateAddresses: allow });
        expect(result.ok).toBe(true);
        expect(result.text).toBe('a < b & c > d');
      },
    );
  });

  it('decompresses a gzip body the server sends despite Accept-Encoding: identity', async () => {
    await withFixture(
      (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
        res.end(zlib.gzipSync(Buffer.from('<html><body><p>zipped content</p></body></html>')));
      },
      async ({ base, allow }) => {
        const result = await fetchUrl(`${base}/gz`, { allowPrivateAddresses: allow });
        expect(result.ok).toBe(true);
        expect(result.text).toContain('zipped content');
      },
    );
  });

  it('refuses a non-textual content type instead of feeding bytes to the council', async () => {
    await withFixture(
      (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end(Buffer.from('%PDF-1.4 binary junk'));
      },
      async ({ base, allow }) => {
        const result = await fetchUrl(`${base}/doc.pdf`, { allowPrivateAddresses: allow });
        expect(result.ok).toBe(false);
        expect(result.errorCode).toBe('unsupported_content_type');
      },
    );
  });

  it('reports an HTTP error status as a failed source', async () => {
    await withFixture(
      (req, res) => {
        res.writeHead(503, html());
        res.end('<html><body>nope</body></html>');
      },
      async ({ base, allow }) => {
        const result = await fetchUrl(`${base}/down`, { allowPrivateAddresses: allow });
        expect(result.ok).toBe(false);
        expect(result.errorCode).toBe('http_error');
        expect(result.status).toBe(503);
      },
    );
  });

  it('reports a page with no readable text rather than an empty source', async () => {
    await withFixture(
      (req, res) => {
        res.writeHead(200, html());
        res.end('<html><body><script>var app = 1;</script></body></html>');
      },
      async ({ base, allow }) => {
        const result = await fetchUrl(`${base}/spa`, { allowPrivateAddresses: allow });
        expect(result.ok).toBe(false);
        expect(result.errorCode).toBe('empty_extraction');
      },
    );
  });
});

describe('fetchUrl — hard limits', () => {
  it('stops reading at the byte cap instead of buffering an endless body', async () => {
    let bytesWritten = 0;
    await withFixture(
      (req, res) => {
        res.writeHead(200, html());
        // Far more than the cap, written until the socket goes away.
        const chunk = `<p>${'x'.repeat(4000)}</p>`;
        const pump = () => {
          while (res.write(chunk)) {
            bytesWritten += chunk.length;
            if (bytesWritten > 5_000_000) return res.end();
          }
        };
        res.on('drain', pump);
        pump();
      },
      async ({ base, allow }) => {
        const result = await fetchUrl(`${base}/huge`, {
          allowPrivateAddresses: allow,
          maxBytes: 20_000,
          maxChars: 100_000,
        });
        expect(result.ok).toBe(true);
        expect(result.bytes).toBeLessThanOrEqual(20_000);
        expect(result.bytesTruncated).toBe(true);
      },
    );
  });

  it('gives up at the timeout instead of hanging the council run', async () => {
    await withFixture(
      (req, res) => {
        // Headers, then silence.
        res.writeHead(200, html());
        res.write('<html><body>');
      },
      async ({ base, allow }) => {
        const started = Date.now();
        const result = await fetchUrl(`${base}/slow`, { allowPrivateAddresses: allow, timeoutMs: 250 });
        expect(result.ok).toBe(false);
        expect(result.errorCode).toBe('timeout');
        expect(Date.now() - started).toBeLessThan(3000);
      },
    );
  });

  it('applies the per-page character budget with a visible truncation marker', async () => {
    await withFixture(
      (req, res) => {
        res.writeHead(200, html());
        res.end(`<html><body><p>${'word '.repeat(2000)}</p></body></html>`);
      },
      async ({ base, allow }) => {
        const result = await fetchUrl(`${base}/long`, { allowPrivateAddresses: allow, maxChars: 300 });
        expect(result.ok).toBe(true);
        expect(result.truncated).toBe(true);
        expect(result.text).toMatch(/\[truncated: \d+ more characters omitted\]/);
      },
    );
  });

  it('stops after the redirect cap', async () => {
    await withFixture(
      (req, res) => {
        const n = Number(req.url.slice(1)) || 0;
        res.writeHead(302, { Location: `/${n + 1}` });
        res.end();
      },
      async ({ base, allow }) => {
        const result = await fetchUrl(`${base}/0`, { allowPrivateAddresses: allow, maxRedirects: 2 });
        expect(result.ok).toBe(false);
        expect(result.errorCode).toBe('too_many_redirects');
      },
    );
  });

  it('follows a redirect within the cap and reports the final URL', async () => {
    await withFixture(
      (req, res) => {
        if (req.url === '/start') {
          res.writeHead(302, { Location: '/end' });
          return res.end();
        }
        res.writeHead(200, html());
        res.end('<html><head><title>Landed</title></head><body><p>arrived here</p></body></html>');
      },
      async ({ base, allow }) => {
        const result = await fetchUrl(`${base}/start`, { allowPrivateAddresses: allow });
        expect(result.ok).toBe(true);
        expect(result.title).toBe('Landed');
        expect(result.finalUrl).toBe(`${base}/end`);
      },
    );
  });
});

describe('fetchUrl — SSRF guards apply to redirect hops, not just the first URL', () => {
  const redirectTo = (target) => (req, res) => {
    res.writeHead(302, { Location: target });
    res.end();
  };

  it('refuses a redirect into the cloud metadata endpoint', async () => {
    await withFixture(redirectTo('http://169.254.169.254/latest/meta-data/'), async ({ base, allow }) => {
      const result = await fetchUrl(`${base}/bounce`, { allowPrivateAddresses: allow });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('blocked_address');
      expect(result.viaRedirect).toBe(true);
    });
  });

  it('refuses a redirect into an RFC1918 range', async () => {
    for (const target of ['http://10.0.0.5/secret', 'http://192.168.1.1/admin', 'http://[fd00::1]/']) {
      // eslint-disable-next-line no-await-in-loop
      await withFixture(redirectTo(target), async ({ base, allow }) => {
        const result = await fetchUrl(`${base}/bounce`, { allowPrivateAddresses: allow });
        expect(result.ok, target).toBe(false);
        expect(result.errorCode, target).toBe('blocked_address');
        expect(result.viaRedirect, target).toBe(true);
      });
    }
  });

  it('refuses a redirect into a non-http scheme', async () => {
    await withFixture(redirectTo('file:///etc/passwd'), async ({ base, allow }) => {
      const result = await fetchUrl(`${base}/bounce`, { allowPrivateAddresses: allow });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('blocked_scheme');
      expect(result.viaRedirect).toBe(true);
    });
  });

  it('refuses a redirect onto the FreeLLMAPI router', async () => {
    process.env.FREELLMAPI_BASE_URL = 'https://router.example.com';
    resetRouterIdentityCache();
    await withFixture(redirectTo('https://router.example.com/v1/models'), async ({ base, allow }) => {
      const result = await fetchUrl(`${base}/bounce`, { allowPrivateAddresses: allow });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('blocked_router');
      expect(result.viaRedirect).toBe(true);
    });
  });

  it('refuses a redirect onto a blocked port', async () => {
    await withFixture(redirectTo('http://example.com:6379/'), async ({ base, allow }) => {
      const result = await fetchUrl(`${base}/bounce`, { allowPrivateAddresses: allow });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('blocked_port');
    });
  });
});

describe('fetchUrl — default posture', () => {
  it('refuses a loopback fixture when no exemption is passed', async () => {
    await withFixture(
      (req, res) => {
        res.writeHead(200, html());
        res.end('<html><body><p>should never be read</p></body></html>');
      },
      async ({ base }) => {
        const result = await fetchUrl(`${base}/page`);
        expect(result.ok).toBe(false);
        expect(result.errorCode).toBe('blocked_address');
      },
    );
  });

  it('never throws, whatever it is handed', async () => {
    for (const input of ['', 'not a url', 'file:///etc/passwd', 'http://999.999.999.999/', null, undefined]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await fetchUrl(input, { timeoutMs: 500 });
      expect(result.ok).toBe(false);
      expect(typeof result.errorCode).toBe('string');
    }
  });
});

// ---------------------------------------------------------------------------

describe('extractReadableText', () => {
  it('decodes numeric and named entities after tags are stripped', () => {
    const { text } = extractReadableText('<p>caf&eacute; &#233; &#x2014; &amp;amp; &nbsp;x</p>');
    expect(text).toContain('&amp;'); // "&amp;amp;" decodes once, to "&amp;"
    expect(text).toContain('—');
    expect(text).toContain('é');
  });

  it('cannot be tricked into resurrecting a tag from entity-escaped text', () => {
    const { text } = extractReadableText('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
    expect(text).toContain('<script>alert(1)</script>');
  });

  it('drops an unclosed script tag rather than leaking its source', () => {
    const { text } = extractReadableText('<body><script src="x.js"><p>real text</p></body>');
    expect(text).toContain('real text');
    expect(text).not.toContain('x.js');
  });

  it('collapses runaway whitespace and blank lines', () => {
    const { text } = extractReadableText('<p>a</p>\n\n\n\n<p>b</p>       <p>c</p>');
    expect(text).toBe('a\n\nb\n\nc');
  });

  it('returns an empty title when the page has none', () => {
    expect(extractReadableText('<p>hi</p>').title).toBe('');
  });
});

describe('decodeEntities', () => {
  it('leaves an unknown entity alone rather than mangling it', () => {
    expect(decodeEntities('a &notarealentity; b')).toBe('a &notarealentity; b');
  });
  it('rejects an out-of-range code point', () => {
    expect(decodeEntities('&#1114112;')).toBe('&#1114112;');
  });
});

// ---------------------------------------------------------------------------

describe('truncateWithMarker', () => {
  it('leaves text under the budget untouched', () => {
    expect(truncateWithMarker('short', 100)).toEqual({ text: 'short', truncated: false, omitted: 0 });
  });

  it('marks the cut and says how much is missing', () => {
    const out = truncateWithMarker('a'.repeat(500), 100);
    expect(out.truncated).toBe(true);
    expect(out.omitted).toBe(400);
    expect(out.text).toContain('[truncated: 400 more characters omitted]');
  });

  it('prefers a word boundary near the cut', () => {
    const out = truncateWithMarker(`${'word '.repeat(50)}TAIL`, 100);
    expect(out.text.split('\n')[0]).not.toMatch(/wor$/);
  });

  it('handles a zero budget without producing silent emptiness', () => {
    const out = truncateWithMarker('abc', 0);
    expect(out.text).toContain('[truncated: all 3 characters omitted]');
  });
});

describe('buildContextBlock — total context budget', () => {
  const source = (n, chars) => ({
    ok: true,
    title: `Title ${n}`,
    url: `https://example.com/${n}`,
    finalUrl: `https://example.com/${n}`,
    text: `body${n} `.repeat(Math.ceil(chars / 6)).slice(0, chars),
  });

  it('labels each source with its number and URL', () => {
    const block = buildContextBlock([source(1, 100), source(2, 100)], { maxChars: 5000 });
    expect(block.text).toContain('[Source 1] Title 1');
    expect(block.text).toContain('URL: https://example.com/1');
    expect(block.text).toContain('[Source 2] Title 2');
    expect(block.includedCount).toBe(2);
    expect(block.truncated).toBe(false);
  });

  it('never exceeds the budget, and says where it cut', () => {
    const maxChars = 1200;
    const block = buildContextBlock([source(1, 5000), source(2, 5000), source(3, 5000)], { maxChars });
    expect(block.text.length).toBeLessThanOrEqual(maxChars + 200); // + the marker itself
    expect(block.truncated).toBe(true);
    expect(block.text).toMatch(/\[truncated: \d+ more characters omitted\]/);
  });

  it('says how many sources were dropped entirely', () => {
    const block = buildContextBlock([source(1, 4000), source(2, 4000), source(3, 4000)], { maxChars: 900 });
    expect(block.omittedCount).toBeGreaterThan(0);
    expect(block.text).toMatch(/\[truncated: \d+ further source\(s\) omitted/);
  });

  it('ignores failed sources', () => {
    const block = buildContextBlock(
      [{ ok: false, url: 'https://bad.example', errorCode: 'timeout' }, source(1, 50)],
      { maxChars: 5000 },
    );
    expect(block.includedCount).toBe(1);
    expect(block.text).not.toContain('bad.example');
  });
});

// ---------------------------------------------------------------------------

describe('extractUrls', () => {
  it('finds http(s) URLs typed into a message', () => {
    expect(extractUrls('check https://example.com/a and http://b.test/c please')).toEqual([
      'https://example.com/a',
      'http://b.test/c',
    ]);
  });
  it('does not swallow trailing sentence punctuation', () => {
    expect(extractUrls('see https://example.com/page.')).toEqual(['https://example.com/page']);
    expect(extractUrls('(https://example.com/x)')).toEqual(['https://example.com/x']);
  });
  it('de-duplicates and honours the limit', () => {
    expect(extractUrls('https://a.test https://a.test https://b.test https://c.test', 2)).toEqual([
      'https://a.test',
      'https://b.test',
    ]);
  });
  it('ignores non-http schemes and bare domains', () => {
    expect(extractUrls('file:///etc/passwd www.example.com ftp://x.test')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe('resolveSearchProvider', () => {
  it('defaults to the keyless DuckDuckGo endpoint', () => {
    expect(resolveSearchProvider({}).provider).toBe('duckduckgo');
  });
  it('prefers Brave when a key is present', () => {
    expect(resolveSearchProvider({ SEARCH_API_KEY: 'k' }).provider).toBe('brave');
  });
  it('honours an explicit choice', () => {
    expect(resolveSearchProvider({ SEARCH_PROVIDER: 'duckduckgo', SEARCH_API_KEY: 'k' }).provider).toBe('duckduckgo');
    expect(resolveSearchProvider({ SEARCH_PROVIDER: 'none' }).provider).toBe('none');
  });
  it('degrades to none when brave is demanded without a key', () => {
    expect(resolveSearchProvider({ SEARCH_PROVIDER: 'brave' }).provider).toBe('none');
  });
});

describe('parseDuckDuckGoHtml', () => {
  // A trimmed copy of DDG's html endpoint markup, uddg-wrapped hrefs and all.
  const FIXTURE = `
<div class="result results_links">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Falpha&amp;rut=abc">Alpha &amp; Co</a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Falpha">The <b>alpha</b> snippet.</a>
</div>
<div class="result results_links">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fbeta">Beta</a>
  </h2>
  <a class="result__snippet">Beta snippet.</a>
</div>`;

  it('pulls title, unwrapped URL and snippet out of the markup', () => {
    const results = parseDuckDuckGoHtml(FIXTURE, 5);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      title: 'Alpha & Co',
      url: 'https://example.com/alpha',
      snippet: 'The alpha snippet.',
    });
    expect(results[1].url).toBe('https://example.org/beta');
  });

  it('honours the result limit', () => {
    expect(parseDuckDuckGoHtml(FIXTURE, 1)).toHaveLength(1);
  });

  it('returns nothing — rather than guessing — when the markup changes', () => {
    expect(parseDuckDuckGoHtml('<div class="brand-new-markup">Alpha</div>', 5)).toEqual([]);
    expect(parseDuckDuckGoHtml('<html><body>Bot challenge, please solve.</body></html>', 5)).toEqual([]);
  });
});

describe('webSearch — graceful unavailability', () => {
  it('reports search_disabled when no provider is configured', async () => {
    const out = await webSearch('anything', { env: { SEARCH_PROVIDER: 'none' } });
    expect(out.ok).toBe(false);
    expect(out.errorCode).toBe('search_disabled');
    expect(out.results).toBeUndefined();
  });

  it('reports search_disabled when brave is demanded without a key', async () => {
    const out = await webSearch('anything', { env: { SEARCH_PROVIDER: 'brave' } });
    expect(out.ok).toBe(false);
    expect(out.errorCode).toBe('search_disabled');
  });

  it('refuses an empty query', async () => {
    expect((await webSearch('   ', { env: {} })).errorCode).toBe('empty_query');
  });

  it('never throws and never fabricates when the endpoint is unreachable', async () => {
    // DNS for the real endpoint may or may not resolve in a sandbox; either
    // way the contract is the same — ok:false with a reason, no results.
    const out = await webSearch('test query', {
      env: { SEARCH_PROVIDER: 'duckduckgo' },
      timeoutMs: 1500,
    });
    expect(typeof out.ok).toBe('boolean');
    if (!out.ok) {
      expect(typeof out.errorCode).toBe('string');
      expect(out.results).toBeUndefined();
    } else {
      expect(Array.isArray(out.results)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------

describe('gatherWebContext — orchestration', () => {
  const page = (n, text = `content of page ${n}`) => ({
    ok: true,
    url: `https://example.com/${n}`,
    finalUrl: `https://example.com/${n}`,
    title: `Page ${n}`,
    text,
    truncated: false,
  });

  it('reads URLs typed into the message and skips search when told to', async () => {
    const statuses = [];
    const fetched = [];
    const out = await gatherWebContext({
      message: 'summarise https://example.com/1 for me',
      explicitUrlsOnly: true,
      onStatus: (m) => statuses.push(m),
      deps: {
        fetchUrl: async (url) => {
          fetched.push(url);
          return page(1);
        },
        webSearch: async () => {
          throw new Error('search must not run');
        },
      },
    });

    expect(fetched).toEqual(['https://example.com/1']);
    expect(out.ok).toBe(true);
    expect(out.searchStatus).toBe('skipped');
    expect(out.systemPrompt).toBe(WEB_SYSTEM_PROMPT);
    expect(out.extraContext).toContain('[Source 1] Page 1');
    expect(statuses[0]).toBe('Reading example.com…');
    expect(statuses.at(-1)).toBe('Read 1 source.');
  });

  it('searches, then reads the hits, emitting splash-style status lines', async () => {
    const statuses = [];
    const out = await gatherWebContext({
      message: 'who won yesterday',
      maxSources: 2,
      onStatus: (m) => statuses.push(m),
      deps: {
        webSearch: async () => ({
          ok: true,
          provider: 'duckduckgo',
          results: [
            { title: 'One', url: 'https://example.com/1', snippet: '' },
            { title: 'Two', url: 'https://example.com/2', snippet: '' },
            { title: 'Three', url: 'https://example.com/3', snippet: '' },
          ],
        }),
        fetchUrl: async (url) => page(url.split('/').pop()),
      },
    });

    expect(statuses).toContain('Searching the web…');
    expect(statuses).toContain('Reading example.com…');
    expect(statuses.at(-1)).toBe('Read 2 sources.');
    expect(out.ok).toBe(true);
    expect(out.searchStatus).toBe('ok');
    // maxSources capped it at two, so the third hit was never opened.
    expect(out.sources).toHaveLength(2);
  });

  it('degrades honestly when search is unavailable', async () => {
    const statuses = [];
    const out = await gatherWebContext({
      message: 'what happened today',
      onStatus: (m) => statuses.push(m),
      deps: {
        webSearch: async () => ({ ok: false, errorCode: 'no_results_parsed', reason: 'markup changed' }),
        fetchUrl: async () => {
          throw new Error('nothing to fetch');
        },
      },
    });

    expect(out.ok).toBe(false);
    expect(out.extraContext).toBeNull();
    expect(out.systemPrompt).toBeNull();
    expect(out.searchStatus).toBe('unavailable');
    expect(out.sources).toEqual([]);
    expect(statuses).toContain('Search unavailable — answering without the web.');
    expect(out.notes.join(' ')).toContain('markup changed');
  });

  it('falls back to search when the typed URL cannot be read', async () => {
    const out = await gatherWebContext({
      message: 'summarise https://blocked.example/x',
      deps: {
        fetchUrl: async (url) =>
          url.includes('blocked.example')
            ? { ok: false, url, errorCode: 'blocked_address', reason: 'private range' }
            : page('ok'),
        webSearch: async () => ({ ok: true, results: [{ title: 'Backup', url: 'https://example.com/ok', snippet: '' }] }),
      },
    });

    expect(out.ok).toBe(true);
    expect(out.searchStatus).toBe('ok');
    expect(out.failedSources).toHaveLength(1);
    expect(out.failedSources[0].errorCode).toBe('blocked_address');
  });

  it('reports failure without throwing when every source fails', async () => {
    const out = await gatherWebContext({
      message: 'read https://a.test/1',
      explicitUrlsOnly: true,
      deps: { fetchUrl: async (url) => ({ ok: false, url, errorCode: 'timeout', reason: 'too slow' }) },
    });
    expect(out.ok).toBe(false);
    expect(out.extraContext).toBeNull();
    expect(out.sources).toEqual([]);
  });

  it('only numbers the sources that actually fit the context budget', async () => {
    const out = await gatherWebContext({
      message: 'https://example.com/1 https://example.com/2 https://example.com/3',
      explicitUrlsOnly: true,
      contextMaxChars: 700,
      deps: { fetchUrl: async (url) => page(url.split('/').pop(), 'z'.repeat(3000)) },
    });

    expect(out.ok).toBe(true);
    expect(out.truncated).toBe(true);
    // The UI's Nth link and the answer's [Source N] must refer to one page.
    const labelled = out.extraContext.match(/\[Source \d+\]/g) ?? [];
    expect(out.sources).toHaveLength(labelled.length);
  });

  it('instructs the council to cite and forbids invented sources', () => {
    expect(WEB_SYSTEM_PROMPT).toContain('[Source N]');
    expect(WEB_SYSTEM_PROMPT).toMatch(/never invent a source/i);
  });
});

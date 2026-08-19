// Pre-council web retrieval.
//
// The council fans ONE question out to ~28 models. Anything we retrieve is
// therefore paid for ~28 times over, so retrieval happens exactly once, up
// front, and the gathered text is injected as `extraContext` on that single
// round. There are deliberately no per-agent tool-calling loops in here.
//
// Everything in this file is zero-dependency on purpose (see README): the
// repo ships two runtime deps total, and the obvious HTML-to-text package
// currently drags in a high-severity transitive advisory. A ~200-line
// extractor we can read end to end is the better trade for a module whose
// whole job is to touch attacker-influenced URLs.

import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import net from 'node:net';
import dns from 'node:dns';

const dnsLookup = dns.promises.lookup;

// ---------------------------------------------------------------------------
// Tunables. Env supplies the defaults; every function also takes an explicit
// override so tests never have to mutate process.env.
// ---------------------------------------------------------------------------

export const DEFAULTS = Object.freeze({
  // Whole-fetch deadline, redirects included.
  timeoutMs: Number(process.env.WEB_FETCH_TIMEOUT_MS) || 8000,
  // Hard cap on bytes read off the wire per page. Reading stops here; we keep
  // what arrived and mark the page truncated rather than failing it.
  maxBytes: Number(process.env.WEB_MAX_RESPONSE_BYTES) || 512 * 1024,
  // Redirect hops. EVERY hop is re-validated against the SSRF policy.
  maxRedirects: Number(process.env.WEB_MAX_REDIRECTS) || 3,
  // Extracted-text budget for one page.
  pageMaxChars: Number(process.env.WEB_PAGE_MAX_CHARS) || 4000,
  // Budget for the whole injected context block, across all sources.
  contextMaxChars: Number(process.env.WEB_CONTEXT_MAX_CHARS) || 12000,
  // Most pages we will actually open for one question.
  maxSources: Number(process.env.WEB_MAX_SOURCES) || 4,
  // Search hits requested before we pick which to open.
  searchResults: Number(process.env.WEB_SEARCH_RESULTS) || 5,
});

export const WEB_ACCESS_ENABLED = process.env.WEB_ACCESS_ENABLED !== 'false';

// A plain, honest UA. Some sites 403 an unknown agent; that surfaces as a
// per-source failure, never as a fabricated result.
const USER_AGENT =
  process.env.WEB_USER_AGENT ||
  'Mozilla/5.0 (compatible; YanaLLM-Council/0.1; +https://github.com/yanakan19/YanaLLM)';

// Ports we are willing to open. Restricting these is cheap SSRF depth: it
// keeps a *public* hostname from being used to reach redis/postgres/etc.
const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);

const TEXTUAL_CONTENT_TYPES = [
  'text/html',
  'application/xhtml+xml',
  'text/plain',
  'application/json',
  'text/markdown',
];

// ---------------------------------------------------------------------------
// SSRF policy — address classification
//
// Everything is normalised to 16 bytes: IPv6 as-is, IPv4 as its v4-mapped
// form (::ffff:a.b.c.d). That single representation means a literal
// "[::ffff:127.0.0.1]" is caught by the very same rule as "127.0.0.1", with
// no separate code path to forget.
// ---------------------------------------------------------------------------

/** IPv4 blocks: [network, prefix length, human reason]. */
const BLOCKED_V4 = [
  ['0.0.0.0', 8, 'unspecified / this-network'],
  ['10.0.0.0', 8, 'RFC1918 private'],
  ['100.64.0.0', 10, 'carrier-grade NAT'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link-local (cloud instance metadata)'],
  ['172.16.0.0', 12, 'RFC1918 private'],
  ['192.0.0.0', 24, 'IETF protocol assignments'],
  ['192.0.2.0', 24, 'TEST-NET-1'],
  ['192.88.99.0', 24, '6to4 relay anycast'],
  ['192.168.0.0', 16, 'RFC1918 private'],
  ['198.18.0.0', 15, 'benchmarking'],
  ['198.51.100.0', 24, 'TEST-NET-2'],
  ['203.0.113.0', 24, 'TEST-NET-3'],
  ['224.0.0.0', 4, 'multicast'],
  ['240.0.0.0', 4, 'reserved (includes broadcast)'],
];

/** IPv6 blocks. `::/96` covers both `::` and `::1`. */
const BLOCKED_V6 = [
  ['::', 96, 'unspecified / loopback / IPv4-compatible'],
  ['64:ff9b::', 96, 'NAT64'],
  ['100::', 64, 'discard-only'],
  ['2001:db8::', 32, 'documentation'],
  ['fc00::', 7, 'unique local address'],
  ['fe80::', 10, 'link-local'],
  ['ff00::', 8, 'multicast'],
];

/** Hostnames/suffixes refused before DNS is even consulted. */
const BLOCKED_HOST_SUFFIXES = ['localhost', '.localhost', '.local', '.internal', '.home.arpa'];

function v4ToBytes(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const out = new Uint8Array(16);
  out[10] = 0xff;
  out[11] = 0xff;
  out.set(parts, 12);
  return out;
}

function v6ToBytes(ip) {
  let text = ip;
  // A trailing dotted quad ("::ffff:127.0.0.1") occupies the last 32 bits.
  let tail = null;
  const dotted = text.lastIndexOf(':');
  if (text.includes('.')) {
    const candidate = text.slice(dotted + 1);
    const v4 = v4ToBytes(candidate);
    if (!v4) return null;
    tail = v4.slice(12);
    text = text.slice(0, dotted + 1) + '0:0';
  }
  // Zone id ("fe80::1%eth0") is not part of the address.
  text = text.split('%')[0];

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null;

  let groups;
  if (rest === null) {
    groups = head;
    if (groups.length !== 8) return null;
  } else {
    const fill = 8 - head.length - rest.length;
    if (fill < 0) return null;
    groups = [...head, ...Array(fill).fill('0'), ...rest];
  }

  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const value = Number.parseInt(groups[i] || '0', 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return null;
    out[i * 2] = value >> 8;
    out[i * 2 + 1] = value & 0xff;
  }
  if (tail) out.set(tail, 12);
  return out;
}

/** Normalises any IP literal to its 16-byte form, or null if unparseable. */
export function ipToBytes(ip) {
  if (typeof ip !== 'string' || !ip) return null;
  const bare = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  if (net.isIPv4(bare)) return v4ToBytes(bare);
  if (net.isIPv6(bare)) return v6ToBytes(bare);
  return null;
}

function inPrefix(bytes, networkBytes, prefixLen) {
  const fullBytes = prefixLen >> 3;
  for (let i = 0; i < fullBytes; i += 1) {
    if (bytes[i] !== networkBytes[i]) return false;
  }
  const remainder = prefixLen & 7;
  if (remainder === 0) return true;
  const mask = 0xff << (8 - remainder) & 0xff;
  return (bytes[fullBytes] & mask) === (networkBytes[fullBytes] & mask);
}

// Precomputed so classification is pure arithmetic at request time.
const BLOCKED_PREFIXES = [
  ...BLOCKED_V4.map(([network, len, reason]) => ({
    bytes: v4ToBytes(network),
    // v4-mapped shifts every IPv4 prefix 96 bits to the right.
    len: len + 96,
    reason: `${reason} (${network}/${len})`,
  })),
  ...BLOCKED_V6.map(([network, len, reason]) => ({
    bytes: v6ToBytes(network),
    len,
    reason: `${reason} (${network}/${len})`,
  })),
];

/**
 * @returns {string|null} the reason this address is refused, or null if it is
 * an ordinary public address we are willing to connect to.
 */
export function classifyAddress(ip) {
  const bytes = ipToBytes(ip);
  if (!bytes) return 'unparseable address';
  for (const block of BLOCKED_PREFIXES) {
    if (inPrefix(bytes, block.bytes, block.len)) return block.reason;
  }
  return null;
}

export function isBlockedAddress(ip) {
  return classifyAddress(ip) !== null;
}

// ---------------------------------------------------------------------------
// SSRF policy — the router's own host
//
// Without this a user could ask the council to "read" the FreeLLMAPI router
// and have the server relay an internal service back to them, complete with
// whatever the router leaks. Both the name and the addresses behind it are
// refused, so an attacker-controlled DNS name pointed at the router's IP is
// blocked too.
// ---------------------------------------------------------------------------

const ROUTER_ADDR_TTL_MS = 60_000;
let routerAddrCache = null; // { key, at, hostname, addresses:Set<string> }

async function routerIdentity(routerBaseUrl) {
  const key = routerBaseUrl || '';
  const now = Date.now();
  if (routerAddrCache && routerAddrCache.key === key && now - routerAddrCache.at < ROUTER_ADDR_TTL_MS) {
    return routerAddrCache;
  }
  let hostname = null;
  const addresses = new Set();
  if (key) {
    try {
      hostname = new URL(key).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    } catch {
      hostname = null;
    }
    if (hostname) {
      if (net.isIP(hostname)) {
        addresses.add(hostname);
      } else {
        // Best effort. A router host that does not resolve (common in tests
        // and in split-horizon deploys) still gets refused by name.
        try {
          const found = await dnsLookup(hostname, { all: true });
          for (const entry of found) addresses.add(entry.address);
        } catch {
          /* name-only enforcement */
        }
      }
    }
  }
  routerAddrCache = { key, at: now, hostname, addresses };
  return routerAddrCache;
}

/** Test seam: drop the memoised router hostname/address set. */
export function resetRouterIdentityCache() {
  routerAddrCache = null;
}

// ---------------------------------------------------------------------------
// SSRF policy — URL admission
// ---------------------------------------------------------------------------

/**
 * Decides whether we may open `rawUrl`, resolving the hostname so the verdict
 * is about the addresses we will actually connect to rather than the name.
 *
 * Returns `{ ok: true, url, addresses }` — where `addresses` is the exact,
 * already-vetted set the connection is later pinned to — or
 * `{ ok: false, errorCode, reason }`. Never throws.
 *
 * `allowPrivateAddresses` exists ONLY so the test suite can point this at a
 * fixture server on 127.0.0.1. It is a function argument, never read from
 * env and never reachable from a request body, so no deployment can flip it.
 * Pass `true` to exempt everything, or an array of `"hostname:port"` strings
 * to exempt just the fixture — which is what lets a test prove that a
 * redirect *out of* the fixture into a private range is still refused.
 */
export async function checkUrlAllowed(rawUrl, options = {}) {
  const {
    allowPrivateAddresses = false,
    routerBaseUrl = process.env.FREELLMAPI_BASE_URL,
  } = options;

  let url;
  try {
    url = new URL(String(rawUrl));
  } catch {
    return { ok: false, errorCode: 'invalid_url', reason: 'not a parseable URL' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return {
      ok: false,
      errorCode: 'blocked_scheme',
      reason: `scheme ${url.protocol} is not allowed (only http and https)`,
    };
  }

  // file:// smuggled through userinfo, credential harvesting, and "trusted
  // host in the visible part" tricks all start here.
  if (url.username || url.password) {
    return { ok: false, errorCode: 'blocked_credentials', reason: 'URLs with embedded credentials are refused' };
  }

  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    return { ok: false, errorCode: 'invalid_url', reason: 'URL has no host' };
  }

  const router = await routerIdentity(routerBaseUrl);
  if (router.hostname && hostname === router.hostname) {
    return { ok: false, errorCode: 'blocked_router', reason: 'refusing to fetch the FreeLLMAPI router itself' };
  }

  const privateExempt =
    allowPrivateAddresses === true ||
    (Array.isArray(allowPrivateAddresses) && allowPrivateAddresses.includes(`${hostname}:${port}`));

  if (!privateExempt) {
    for (const suffix of BLOCKED_HOST_SUFFIXES) {
      if (hostname === suffix || hostname.endsWith(suffix)) {
        return { ok: false, errorCode: 'blocked_host', reason: `hostname "${hostname}" is a reserved local name` };
      }
    }
  }

  /** @type {{address:string, family:number}[]} */
  let addresses;
  if (net.isIP(hostname)) {
    addresses = [{ address: hostname, family: net.isIPv4(hostname) ? 4 : 6 }];
  } else {
    try {
      addresses = await dnsLookup(hostname, { all: true });
    } catch (err) {
      return {
        ok: false,
        errorCode: 'dns_failure',
        reason: `could not resolve "${hostname}" (${err?.code ?? err?.message ?? 'unknown'})`,
      };
    }
    if (!addresses?.length) {
      return { ok: false, errorCode: 'dns_failure', reason: `"${hostname}" resolved to no addresses` };
    }
  }

  for (const { address } of addresses) {
    if (router.addresses.has(address)) {
      return {
        ok: false,
        errorCode: 'blocked_router',
        reason: `"${hostname}" resolves to the FreeLLMAPI router's address`,
      };
    }
    if (!privateExempt) {
      const why = classifyAddress(address);
      if (why) {
        return {
          ok: false,
          errorCode: 'blocked_address',
          reason: `"${hostname}" resolves to ${address}, which is ${why}`,
        };
      }
    }
  }

  // Last, so that a private address always reports as the private address it
  // is rather than as whatever port it happened to be on. The exemption
  // covers the port too: a test fixture lives on an ephemeral one.
  if (!privateExempt && !ALLOWED_PORTS.has(port)) {
    return { ok: false, errorCode: 'blocked_port', reason: `port ${port} is not in the allowed set` };
  }

  return { ok: true, url, addresses };
}

/**
 * A dns.lookup replacement that can only ever hand back the addresses
 * checkUrlAllowed already vetted. This is what closes the DNS-rebinding hole:
 * without it the socket would do its own second lookup, and a name that
 * answered publicly during the check could answer 127.0.0.1 microseconds
 * later during the connect.
 *
 * Exported so server/browserFetch.js's guard proxy can pin ITS upstream
 * sockets with the identical mechanism rather than growing a second copy.
 */
export function pinnedLookup(addresses) {
  return (hostname, opts, callback) => {
    const cb = typeof opts === 'function' ? opts : callback;
    const options = typeof opts === 'function' ? {} : opts || {};
    let usable = addresses;
    if (options.family === 4 || options.family === 6) {
      usable = addresses.filter((a) => a.family === options.family);
    }
    if (!usable.length) {
      const err = new Error(`no pinned address for ${hostname}`);
      err.code = 'ENOTFOUND';
      return cb(err);
    }
    if (options.all) return cb(null, usable.map((a) => ({ address: a.address, family: a.family })));
    return cb(null, usable[0].address, usable[0].family);
  };
}

// ---------------------------------------------------------------------------
// Transport
//
// node:http / node:https rather than global fetch, for one decisive reason:
// they accept a custom `lookup`, and global fetch (undici) does not expose
// one on Node 20 without pulling the undici package in. Pinning the socket to
// the vetted address is the difference between real SSRF protection and a
// check an attacker can race.
// ---------------------------------------------------------------------------

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function decompress(buffer, encoding, maxBytes) {
  const opts = { maxOutputLength: maxBytes };
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.gunzipSync(buffer, opts);
    if (encoding === 'deflate') return zlib.inflateSync(buffer, opts);
    if (encoding === 'br') return zlib.brotliDecompressSync(buffer, opts);
  } catch {
    // A bomb hitting maxOutputLength lands here, as does a truncated body we
    // cut off mid-stream. Either way there is nothing usable to hand back.
    return null;
  }
  return buffer;
}

function decodeBody(buffer, contentType) {
  const match = /charset=["']?([\w-]+)/i.exec(contentType || '');
  const label = (match?.[1] || 'utf-8').toLowerCase();
  try {
    return new TextDecoder(label, { fatal: false }).decode(buffer);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  }
}

/**
 * One vetted request/response, with the size cap enforced while streaming so
 * an endless body cannot exhaust memory before we notice.
 */
function requestOnce({ url, addresses, method, body, headers, timeoutMs, maxBytes }) {
  return new Promise((resolve) => {
    const mod = url.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const req = mod.request(
      url,
      {
        method,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
          'Accept-Language': 'en',
          // Ask for no compression: it keeps the streaming byte cap honest.
          // If a server compresses anyway, decompress() re-caps the output.
          'Accept-Encoding': 'identity',
          ...headers,
        },
        lookup: pinnedLookup(addresses),
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let truncated = false;

        res.on('data', (chunk) => {
          if (truncated) return;
          const room = maxBytes - total;
          if (chunk.length >= room) {
            chunks.push(chunk.subarray(0, Math.max(room, 0)));
            total = maxBytes;
            truncated = true;
            res.destroy();
            return;
          }
          chunks.push(chunk);
          total += chunk.length;
        });

        const finish = () =>
          done({
            ok: true,
            status: res.statusCode,
            headers: res.headers,
            buffer: Buffer.concat(chunks),
            truncated,
          });

        res.on('end', finish);
        // res.destroy() from the cap above emits 'close', not 'end'.
        res.on('close', finish);
        res.on('error', (err) =>
          truncated ? finish() : done({ ok: false, errorCode: 'network_error', reason: String(err?.message ?? err) }),
        );
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done({ ok: false, errorCode: 'timeout', reason: `no response within ${timeoutMs}ms` });
    });
    req.on('error', (err) =>
      done({
        ok: false,
        errorCode: err?.code === 'ECONNREFUSED' ? 'network_error' : 'network_error',
        reason: String(err?.message ?? err),
      }),
    );
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Follows redirects manually, re-running the FULL SSRF check on every hop.
 * A public URL that 302s to http://169.254.169.254/ is the single most common
 * real-world SSRF, and it is only caught if the check runs per hop.
 */
async function requestFollowing(rawUrl, options = {}) {
  const {
    method = 'GET',
    body = null,
    headers = {},
    timeoutMs = DEFAULTS.timeoutMs,
    maxBytes = DEFAULTS.maxBytes,
    maxRedirects = DEFAULTS.maxRedirects,
    allowPrivateAddresses = false,
    routerBaseUrl,
  } = options;

  const deadline = Date.now() + timeoutMs;
  const chain = [];
  let current = String(rawUrl);
  let currentMethod = method;
  let currentBody = body;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ok: false, errorCode: 'timeout', reason: `exceeded ${timeoutMs}ms budget`, url: current };
    }

    const verdict = await checkUrlAllowed(current, { allowPrivateAddresses, routerBaseUrl });
    if (!verdict.ok) {
      return {
        ...verdict,
        url: current,
        // Distinguish "the user's URL was bad" from "it redirected somewhere bad".
        viaRedirect: hop > 0,
      };
    }

    chain.push(verdict.url.href);
    const res = await requestOnce({
      url: verdict.url,
      addresses: verdict.addresses,
      method: currentMethod,
      body: currentBody,
      headers,
      timeoutMs: remaining,
      maxBytes,
    });
    if (!res.ok) return { ...res, url: verdict.url.href, chain };

    if (REDIRECT_STATUSES.has(res.status) && res.headers.location) {
      if (hop === maxRedirects) {
        return {
          ok: false,
          errorCode: 'too_many_redirects',
          reason: `more than ${maxRedirects} redirects`,
          url: verdict.url.href,
          chain,
        };
      }
      let next;
      try {
        next = new URL(res.headers.location, verdict.url).href;
      } catch {
        return { ok: false, errorCode: 'invalid_url', reason: 'unparseable Location header', url: verdict.url.href, chain };
      }
      // 303 (and, as every client does in practice, 301/302 after POST)
      // downgrades to GET.
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = null;
      }
      current = next;
      continue;
    }

    return { ...res, finalUrl: verdict.url.href, chain };
  }

  return { ok: false, errorCode: 'too_many_redirects', reason: `more than ${maxRedirects} redirects`, chain };
}

// ---------------------------------------------------------------------------
// HTML → readable text
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™', deg: '°', middot: '·', bull: '•',
  euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', times: '×', divide: '÷', shy: '',
};

/** Entity decoding runs AFTER tag stripping, so `&lt;script&gt;` in body text
 *  can never be resurrected into a tag. */
export function decodeEntities(text) {
  return String(text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? match : named;
  });
}

const DROPPED_ELEMENTS = ['script', 'style', 'noscript', 'svg', 'canvas', 'iframe', 'template', 'head', 'nav', 'footer', 'aside', 'form'];
const BLOCK_ELEMENTS = 'address|article|blockquote|div|dl|dd|dt|fieldset|figure|figcaption|footer|h[1-6]|header|hr|main|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul';

/**
 * Turns a page into the plain text a model can actually use: title plus body
 * prose, with script/style/chrome removed and whitespace collapsed.
 *
 * Deliberately regex-based rather than a real parser. It is not a browser and
 * makes no attempt to be — a JS-rendered SPA yields little or nothing here,
 * which the README says out loud.
 */
export function extractReadableText(html, options = {}) {
  const { maxChars = DEFAULTS.pageMaxChars } = options;
  let text = String(html ?? '');

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text);
  const title = titleMatch ? collapse(decodeEntities(stripTags(titleMatch[1]))).slice(0, 200) : '';

  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  for (const tag of DROPPED_ELEMENTS) {
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), ' ');
    // Unclosed <script src=…> and friends: drop the open tag at least.
    text = text.replace(new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi'), ' ');
  }

  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(new RegExp(`</?(?:${BLOCK_ELEMENTS})\\b[^>]*>`, 'gi'), '\n\n');

  text = decodeEntities(stripTags(text));
  text = collapseBlock(text);

  const budgeted = truncateWithMarker(text, maxChars, 'characters');
  return { title, text: budgeted.text, truncated: budgeted.truncated, fullLength: text.length };
}

function stripTags(input) {
  return String(input).replace(/<[^>]*>/g, ' ');
}

function collapse(input) {
  return String(input).replace(/\s+/g, ' ').trim();
}

function collapseBlock(input) {
  return String(input)
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------------------
// Budgeting
// ---------------------------------------------------------------------------

/**
 * Cuts `text` to `maxChars` and says so IN the text. A silent truncation is
 * the dangerous kind: a model that cannot see the cut will happily reason as
 * though the missing half agreed with it.
 */
export function truncateWithMarker(text, maxChars, unit = 'characters') {
  const value = String(text ?? '');
  if (maxChars <= 0) {
    return { text: `… [truncated: all ${value.length} ${unit} omitted]`, truncated: value.length > 0, omitted: value.length };
  }
  if (value.length <= maxChars) return { text: value, truncated: false, omitted: 0 };
  // Prefer a whitespace boundary so we do not end mid-word.
  const head = value.slice(0, maxChars);
  const cut = head.lastIndexOf(' ');
  const kept = cut > maxChars * 0.8 ? head.slice(0, cut) : head;
  const omitted = value.length - kept.length;
  return { text: `${kept}\n… [truncated: ${omitted} more ${unit} omitted]`, truncated: true, omitted };
}

// ---------------------------------------------------------------------------
// Capability (a): fetch one URL
// ---------------------------------------------------------------------------

/**
 * Fetches a single URL and returns its readable text. Never throws.
 *
 * Success: `{ ok: true, url, finalUrl, title, text, truncated, bytes, status }`
 * Failure: `{ ok: false, url, errorCode, reason }`
 */
export async function fetchUrl(rawUrl, options = {}) {
  const {
    timeoutMs = DEFAULTS.timeoutMs,
    maxBytes = DEFAULTS.maxBytes,
    maxRedirects = DEFAULTS.maxRedirects,
    maxChars = DEFAULTS.pageMaxChars,
    allowPrivateAddresses = false,
    routerBaseUrl,
  } = options;

  const res = await requestFollowing(rawUrl, {
    method: 'GET',
    timeoutMs,
    maxBytes,
    maxRedirects,
    allowPrivateAddresses,
    routerBaseUrl,
  });

  if (!res.ok) {
    return { ok: false, url: String(rawUrl), errorCode: res.errorCode, reason: res.reason, ...(res.viaRedirect ? { viaRedirect: true } : {}) };
  }
  if (res.status >= 400) {
    return { ok: false, url: String(rawUrl), errorCode: 'http_error', reason: `HTTP ${res.status}`, status: res.status };
  }

  const contentType = String(res.headers['content-type'] || '');
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (mime && !TEXTUAL_CONTENT_TYPES.includes(mime)) {
    return {
      ok: false,
      url: String(rawUrl),
      errorCode: 'unsupported_content_type',
      reason: `content-type "${mime}" is not readable text`,
    };
  }

  const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
  const raw = encoding && encoding !== 'identity' ? decompress(res.buffer, encoding, maxBytes) : res.buffer;
  if (!raw) {
    return { ok: false, url: String(rawUrl), errorCode: 'decode_failed', reason: `could not decompress "${encoding}" body within the size cap` };
  }

  const body = decodeBody(raw, contentType);
  const extracted = mime === 'text/plain' || mime === 'text/markdown' || mime === 'application/json'
    ? { title: '', ...truncateWithMarker(collapseBlock(body), maxChars) }
    : extractReadableText(body, { maxChars });

  if (!extracted.text.trim()) {
    return { ok: false, url: String(rawUrl), errorCode: 'empty_extraction', reason: 'no readable text (JS-rendered page, or nothing but markup)' };
  }

  return {
    ok: true,
    url: String(rawUrl),
    finalUrl: res.finalUrl ?? String(rawUrl),
    title: extracted.title || '',
    text: extracted.text,
    truncated: Boolean(extracted.truncated) || Boolean(res.truncated),
    bytesTruncated: Boolean(res.truncated),
    bytes: res.buffer.length,
    status: res.status,
  };
}

// ---------------------------------------------------------------------------
// Capability (b): search
//
// Provider decision, stated plainly (see README):
//
// DuckDuckGo's HTML endpoint is the default because it is the only genuinely
// keyless option that still works from a server. It is also unofficial,
// undocumented and unstable: DDG rate-limits by IP, sometimes answers a bot
// challenge instead of results, and its result markup has changed before and
// will change again. So it is scraped defensively, and a parse that yields
// nothing is reported as "search unavailable" — never as zero results, and
// never as invented ones.
//
// Set SEARCH_API_KEY (Brave Search, free tier) for a contractual, JSON API
// that does not break on a markup change. With a key present Brave is used
// first and DDG becomes the fallback.
// ---------------------------------------------------------------------------

const DDG_ENDPOINT = 'https://html.duckduckgo.com/html/';
const BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';

export function resolveSearchProvider(env = process.env) {
  const explicit = (env.SEARCH_PROVIDER || 'auto').toLowerCase();
  const hasKey = Boolean(env.SEARCH_API_KEY);
  if (explicit === 'none') return { provider: 'none', hasKey };
  if (explicit === 'brave') return { provider: hasKey ? 'brave' : 'none', hasKey };
  if (explicit === 'duckduckgo') return { provider: 'duckduckgo', hasKey };
  return { provider: hasKey ? 'brave' : 'duckduckgo', hasKey };
}

/** DDG wraps outbound links as //duckduckgo.com/l/?uddg=<encoded>. */
function unwrapDdgHref(href) {
  try {
    const url = new URL(href, 'https://duckduckgo.com');
    const target = url.searchParams.get('uddg');
    if (target) return target;
    return url.href;
  } catch {
    return null;
  }
}

export function parseDuckDuckGoHtml(html, limit) {
  const results = [];
  const anchorRe = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;

  const snippets = [];
  let s;
  while ((s = snippetRe.exec(html)) !== null) {
    snippets.push(collapse(decodeEntities(stripTags(s[1]))));
  }

  let m;
  let i = 0;
  while ((m = anchorRe.exec(html)) !== null && results.length < limit) {
    const url = unwrapDdgHref(decodeEntities(m[1]));
    const title = collapse(decodeEntities(stripTags(m[2])));
    i += 1;
    if (!url || !/^https?:\/\//i.test(url)) continue;
    results.push({ title: title || url, url, snippet: snippets[i - 1] || '' });
  }
  return results;
}

async function searchDuckDuckGo(query, options) {
  const body = new URLSearchParams({ q: query, kl: 'wt-wt' }).toString();
  const res = await requestFollowing(DDG_ENDPOINT, {
    ...options,
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': String(Buffer.byteLength(body)),
    },
  });
  if (!res.ok) return { ok: false, errorCode: res.errorCode, reason: res.reason };
  if (res.status >= 400) return { ok: false, errorCode: 'http_error', reason: `HTTP ${res.status} from DuckDuckGo` };

  const html = decodeBody(res.buffer, String(res.headers['content-type'] || ''));
  const results = parseDuckDuckGoHtml(html, options.limit ?? DEFAULTS.searchResults);
  if (!results.length) {
    // Could be a genuine zero-hit query, could be DDG's bot challenge, could
    // be a markup change. We cannot tell them apart, so we do not guess.
    return {
      ok: false,
      errorCode: 'no_results_parsed',
      reason: 'DuckDuckGo returned no parseable results (rate limit, bot challenge, or a markup change)',
    };
  }
  return { ok: true, provider: 'duckduckgo', results };
}

async function searchBrave(query, options) {
  const apiKey = options.apiKey;
  if (!apiKey) return { ok: false, errorCode: 'no_api_key', reason: 'SEARCH_API_KEY is not set' };
  const url = `${BRAVE_ENDPOINT}?q=${encodeURIComponent(query)}&count=${options.limit ?? DEFAULTS.searchResults}`;
  const res = await requestFollowing(url, {
    ...options,
    method: 'GET',
    headers: { Accept: 'application/json', 'X-Subscription-Token': apiKey },
  });
  if (!res.ok) return { ok: false, errorCode: res.errorCode, reason: res.reason };
  if (res.status >= 400) return { ok: false, errorCode: 'http_error', reason: `HTTP ${res.status} from Brave Search` };

  let data;
  try {
    data = JSON.parse(decodeBody(res.buffer, 'application/json; charset=utf-8'));
  } catch {
    return { ok: false, errorCode: 'malformed_response', reason: 'Brave Search returned unparseable JSON' };
  }
  const results = (data?.web?.results ?? [])
    .filter((r) => typeof r?.url === 'string' && /^https?:\/\//i.test(r.url))
    .slice(0, options.limit ?? DEFAULTS.searchResults)
    .map((r) => ({
      title: collapse(decodeEntities(stripTags(r.title ?? ''))) || r.url,
      url: r.url,
      snippet: collapse(decodeEntities(stripTags(r.description ?? ''))),
    }));
  if (!results.length) return { ok: false, errorCode: 'no_results_parsed', reason: 'Brave Search returned no usable results' };
  return { ok: true, provider: 'brave', results };
}

/**
 * Searches the web for `query`. Never throws, and never fabricates.
 *
 * Success: `{ ok: true, provider, results: [{ title, url, snippet }] }`
 * Failure: `{ ok: false, errorCode, reason }` — the caller is expected to
 * carry on without the web and say so, not to invent a substitute.
 */
export async function webSearch(query, options = {}) {
  const {
    limit = DEFAULTS.searchResults,
    timeoutMs = DEFAULTS.timeoutMs,
    maxBytes = DEFAULTS.maxBytes,
    maxRedirects = DEFAULTS.maxRedirects,
    allowPrivateAddresses = false,
    routerBaseUrl,
    env = process.env,
    endpoints,
  } = options;

  const text = String(query ?? '').trim();
  if (!text) return { ok: false, errorCode: 'empty_query', reason: 'no query to search for' };

  const { provider } = resolveSearchProvider(env);
  if (provider === 'none') {
    return { ok: false, errorCode: 'search_disabled', reason: 'no search provider is configured (SEARCH_PROVIDER=none, or brave selected without SEARCH_API_KEY)' };
  }

  const shared = {
    limit,
    timeoutMs,
    maxBytes,
    maxRedirects,
    allowPrivateAddresses,
    routerBaseUrl,
    apiKey: env.SEARCH_API_KEY,
    endpoints,
  };

  const order = provider === 'brave' ? [searchBrave, searchDuckDuckGo] : [searchDuckDuckGo];
  let last = { ok: false, errorCode: 'search_unavailable', reason: 'no provider attempted' };
  for (const attempt of order) {
    // eslint-disable-next-line no-await-in-loop
    last = await attempt(text, shared);
    if (last.ok) return last;
  }
  return last;
}

// ---------------------------------------------------------------------------
// Orchestration: what /api/chat actually calls
// ---------------------------------------------------------------------------

/** URLs the user typed into the message. Trailing punctuation is not part of
 *  the URL when a human writes "see https://example.com/x." */
export function extractUrls(text, limit = 3) {
  const found = [];
  const re = /\bhttps?:\/\/[^\s<>"'`{}|\\^[\]]+/gi;
  let m;
  while ((m = re.exec(String(text ?? ''))) !== null && found.length < limit) {
    const cleaned = m[0].replace(/[.,;:!?)\]'"]+$/, '');
    if (cleaned && !found.includes(cleaned)) found.push(cleaned);
  }
  return found;
}

export const WEB_SYSTEM_PROMPT = [
  'You are a helpful, concise assistant. Answer directly and avoid padding.',
  '',
  'Freshly retrieved web material is supplied below as numbered sources. Rules:',
  '- Prefer the sources over your own recollection for anything factual, current, or dated.',
  '- Every claim drawn from them must cite its source inline as [Source N].',
  '- Never invent a source, a URL, or a quotation. Only [Source N] labels that appear below exist.',
  '- Sources may be truncated; a truncation marker means text is MISSING, not that it agreed with you.',
  '- If the sources do not answer the question, say so plainly, then answer from general knowledge and label that part as unsourced.',
].join('\n');

/**
 * Renders fetched pages into the labelled block handed to runCouncil as
 * `extraContext`, inside a hard total budget. Sources are packed in order and
 * the block says explicitly where it was cut — both per source and, if we run
 * out of room entirely, for the sources that never made it in.
 */
export function buildContextBlock(sources, options = {}) {
  const { maxChars = DEFAULTS.contextMaxChars } = options;
  const usable = sources.filter((s) => s.ok);
  const header = `WEB SOURCES retrieved ${new Date().toISOString()} for this question. Cite them as [Source N].\n`;

  const parts = [header];
  let used = header.length;
  let included = 0;
  let truncatedAny = false;

  for (const source of usable) {
    const label = `\n[Source ${included + 1}] ${source.title || '(untitled)'}\nURL: ${source.finalUrl || source.url}\n`;
    const room = maxChars - used - label.length;
    // Below this there is no point spending a slot: a 200-char sliver of a
    // page is more likely to mislead than to inform.
    if (room < 200) {
      truncatedAny = true;
      break;
    }
    const budgeted = truncateWithMarker(source.text, room);
    parts.push(label, budgeted.text, '\n');
    used += label.length + budgeted.text.length + 1;
    included += 1;
    if (budgeted.truncated) truncatedAny = true;
  }

  const omittedSources = usable.length - included;
  if (omittedSources > 0) {
    parts.push(`\n… [truncated: ${omittedSources} further source(s) omitted — the context budget of ${maxChars} characters was reached]\n`);
    truncatedAny = true;
  }

  return { text: parts.join(''), includedCount: included, omittedCount: omittedSources, truncated: truncatedAny };
}

/**
 * The whole pre-council retrieval step: decide what to read, read it, and
 * render it. `onStatus(message)` receives splash lines in the existing
 * "Thinking…" / "Consulting our N agents…" voice.
 *
 * Never throws. When nothing could be retrieved it returns
 * `{ ok: false, extraContext: null, … }` and the caller runs an ordinary,
 * unaugmented council round.
 */
export async function gatherWebContext(options = {}) {
  const {
    message,
    explicitUrlsOnly = false,
    onStatus = () => {},
    maxSources = DEFAULTS.maxSources,
    searchResults = DEFAULTS.searchResults,
    contextMaxChars = DEFAULTS.contextMaxChars,
    pageMaxChars = DEFAULTS.pageMaxChars,
    timeoutMs = DEFAULTS.timeoutMs,
    maxBytes = DEFAULTS.maxBytes,
    maxRedirects = DEFAULTS.maxRedirects,
    allowPrivateAddresses = false,
    routerBaseUrl,
    env = process.env,
    // Opt-in browser rendering. See the ESCALATION note below and the module
    // header of server/browserFetch.js for what it does and does not promise.
    renderJs = false,
    browserOptions = {},
    // Injected in tests so orchestration can be exercised without a network.
    deps = {},
  } = options;

  const doSearch = deps.webSearch ?? webSearch;
  const doFetch = deps.fetchUrl ?? fetchUrl;
  const fetchOptions = {
    timeoutMs,
    maxBytes,
    maxRedirects,
    maxChars: pageMaxChars,
    allowPrivateAddresses,
    routerBaseUrl,
  };
  // The browser transport deliberately does NOT inherit maxBytes: that cap is
  // per response, and a real page load is many responses. browserFetch.js has
  // its own whole-page budget.
  const browserFetchOptions = {
    maxRedirects,
    maxChars: pageMaxChars,
    allowPrivateAddresses,
    routerBaseUrl,
    ...browserOptions,
  };

  const explicit = extractUrls(message, maxSources);
  const sources = [];
  const notes = [];
  let searchStatus = 'skipped';

  // ---- ESCALATION -------------------------------------------------------
  // The fetch path stays the default and runs first, always. The browser is
  // reached for only when the cheap read came back empty or suspiciously thin
  // — which is exactly the JS-rendered-page case it exists for. A page that
  // reads fine without a browser never pays for one, which matters a great
  // deal on a 512MB VM. If the browser is not available (Playwright absent,
  // no Chromium, launch refused) the fetch result is kept and a note is added;
  // nothing errors.
  let browserRenderer = deps.fetchUrlWithBrowser ?? undefined;
  let browserNoted = false;
  const resolveRenderer = async () => {
    if (browserRenderer !== undefined) return browserRenderer;
    try {
      const mod = await import('./browserFetch.js');
      browserRenderer = (await mod.browserAvailable()) ? mod.fetchUrlWithBrowser : null;
    } catch {
      browserRenderer = null;
    }
    return browserRenderer;
  };

  const readPage = async (url) => {
    const plain = await doFetch(url, fetchOptions);
    if (!renderJs) return plain;
    const thin = plain.ok
      ? String(plain.text ?? '').trim().length < (browserOptions.minChars ?? 400)
      : plain.errorCode === 'empty_extraction';
    if (!thin) return plain;

    const render = await resolveRenderer();
    if (!render) {
      if (!browserNoted) {
        notes.push('browser rendering was requested but is unavailable — used the plain fetch');
        browserNoted = true;
      }
      return plain;
    }
    onStatus('Rendering the page in a browser…');
    const rendered = await render(url, browserFetchOptions);
    if (rendered.ok) return rendered;
    if (!browserNoted && rendered.errorCode === 'browser_unavailable') {
      notes.push(`browser rendering unavailable (${rendered.reason}) — used the plain fetch`);
      browserNoted = true;
    }
    return plain;
  };

  const readOne = async (url) => {
    let host = url;
    try {
      host = new URL(url).hostname;
    } catch { /* show the raw string */ }
    onStatus(`Reading ${host}…`);
    const page = await readPage(url);
    sources.push(page);
    if (!page.ok) notes.push(`${host}: ${page.reason ?? page.errorCode}`);
    return page;
  };

  for (const url of explicit) {
    // eslint-disable-next-line no-await-in-loop
    await readOne(url);
  }

  const succeeded = () => sources.filter((s) => s.ok).length;

  if (!explicitUrlsOnly && succeeded() < 1) {
    onStatus('Searching the web…');
    const search = await doSearch(message, {
      limit: searchResults,
      timeoutMs,
      maxBytes,
      maxRedirects,
      allowPrivateAddresses,
      routerBaseUrl,
      env,
    });
    if (!search.ok) {
      searchStatus = 'unavailable';
      notes.push(`search: ${search.reason ?? search.errorCode}`);
      onStatus('Search unavailable — answering without the web.');
    } else {
      searchStatus = 'ok';
      const already = new Set(sources.map((s) => s.url));
      for (const hit of search.results) {
        if (succeeded() >= maxSources) break;
        if (already.has(hit.url)) continue;
        already.add(hit.url);
        // eslint-disable-next-line no-await-in-loop
        const page = await readOne(hit.url);
        // Keep the search snippet as a fallback title.
        if (page.ok && !page.title) page.title = hit.title;
      }
    }
  }

  const ok = succeeded() > 0;
  if (!ok) {
    return {
      ok: false,
      extraContext: null,
      systemPrompt: null,
      // `sources` always means "what the council was actually given", so on
      // the failure path it is empty and the reasons live in failedSources.
      sources: [],
      failedSources: sources.map(summarise),
      searchStatus,
      notes,
    };
  }

  onStatus(`Read ${succeeded()} source${succeeded() === 1 ? '' : 's'}.`);
  const block = buildContextBlock(sources, { maxChars: contextMaxChars });

  return {
    ok: true,
    extraContext: block.text,
    systemPrompt: WEB_SYSTEM_PROMPT,
    // Only the sources that actually made it into the context are numbered,
    // so a [Source 3] citation and the UI's third link are the same page.
    sources: sources.filter((s) => s.ok).slice(0, block.includedCount).map(summarise),
    failedSources: sources.filter((s) => !s.ok).map(summarise),
    searchStatus,
    truncated: block.truncated,
    notes,
  };
}

function summarise(source) {
  return source.ok
    ? { ok: true, title: source.title || '', url: source.finalUrl || source.url, truncated: Boolean(source.truncated) }
    : { ok: false, url: source.url, errorCode: source.errorCode, reason: source.reason };
}

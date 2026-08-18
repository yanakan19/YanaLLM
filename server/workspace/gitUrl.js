// Validation for the one piece of user input that becomes an argument to a
// real `git` process. Everything here is deny-by-default: a URL has to look
// exactly like a plain https clone URL to a public host, or it is rejected.
//
// Two separate threats are being handled, and they need separate answers:
//
//  1. ARGUMENT INJECTION. `git clone <url>` with a url of `--upload-pack=sh -c …`
//     (or `--config=core.sshCommand=…`, or `ext::sh -c …` in an --config'd
//     remote) turns a clone into arbitrary command execution. The primary
//     defence is structural and lives in ingest.js: we spawn git with an argv
//     ARRAY and never a shell string, and we pass `--` before the URL. This
//     module is the second layer — a URL that starts with `-`, or that uses a
//     transport other than https, never reaches git at all.
//  2. SSRF. `git clone https://10.0.0.5/x` makes the server fetch from its own
//     private network. Literal private/loopback/link-local addresses are
//     rejected. See the honest limit noted on isBlockedHost.
export const GIT_URL_MAX_CHARS = 512;

/** Transports git understands that we refuse outright. */
const DENIED_SCHEMES = ['http:', 'git:', 'ssh:', 'file:', 'ext:', 'ftp:', 'ftps:', 'rsync:', 'data:', 'javascript:'];

function envAllowedHosts() {
  const raw = process.env.WORKSPACE_ALLOWED_GIT_HOSTS;
  if (!raw || !raw.trim()) return null; // no allow-list configured => any public host
  return raw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

function reject(reason, message) {
  return { ok: false, reason, message };
}

/**
 * True for hostnames we refuse to clone from because they point back at the
 * host or its private network.
 *
 * HONEST LIMIT: this only inspects the literal hostname. A public DNS name that
 * resolves to 10.x.x.x still passes — defeating that needs resolve-then-pin,
 * which git does not let us do. Set WORKSPACE_ALLOWED_GIT_HOSTS to an explicit
 * host allow-list if you are running this somewhere with a sensitive internal
 * network.
 */
export function isBlockedHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;

  // IPv6 loopback / unspecified / unique-local (fc00::/7) / link-local (fe80::/10)
  if (h === '::1' || h === '::') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true;

  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = v4.slice(1).map(Number);
    if ([a, b].some((n) => n > 255)) return true; // not a valid v4 literal at all
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  // Decimal / octal / hex integer forms of an IP ("2130706433" == 127.0.0.1).
  if (/^(0x[0-9a-f]+|\d+)$/.test(h)) return true;
  return false;
}

/**
 * Validates a user-supplied git clone URL.
 * Returns `{ ok: true, url, host, repoName }` or `{ ok: false, reason, message }`.
 * Never throws.
 */
export function validateGitUrl(input) {
  if (typeof input !== 'string') return reject('not_a_string', 'gitUrl must be a string.');
  const raw = input.trim();
  if (!raw) return reject('empty', 'gitUrl must not be empty.');
  if (raw.length > GIT_URL_MAX_CHARS) {
    return reject('too_long', `gitUrl must be ${GIT_URL_MAX_CHARS} characters or fewer.`);
  }
  // Control characters, newlines and NULs can smuggle extra tokens through
  // anything that later re-parses the string (config files, logs, shells).
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return reject('control_characters', 'gitUrl contains control characters.');
  if (/\s/.test(raw)) return reject('whitespace', 'gitUrl must not contain whitespace.');
  // Belt-and-braces against argument injection even though we build argv arrays.
  if (raw.startsWith('-')) return reject('option_like', 'gitUrl must not start with "-".');

  const lower = raw.toLowerCase();
  for (const scheme of DENIED_SCHEMES) {
    if (lower.startsWith(scheme)) {
      return reject('denied_transport', `Only https:// clone URLs are accepted (got ${scheme.replace(':', '')}).`);
    }
  }
  // scp-style shorthand: git@github.com:owner/repo.git — this IS an ssh clone,
  // and it never parses as a URL, so it has to be caught by shape.
  if (!lower.includes('://') && /^[^/]+@[^/]+:/.test(raw)) {
    return reject('denied_transport', 'scp-style ssh URLs (user@host:path) are not accepted — use https://.');
  }
  if (!lower.startsWith('https://')) {
    return reject('not_https', 'gitUrl must start with https://.');
  }

  // Checked on the RAW string, BEFORE parsing. `new URL()` silently normalises
  // `https://host/a/../../etc/passwd` down to `https://host/etc/passwd`, so a
  // check performed after parsing never sees the traversal — and we would then
  // clone a URL the user never typed. Refusing beats rewriting.
  const rawPathStart = raw.indexOf('/', 'https://'.length);
  if (rawPathStart !== -1) {
    const rawPath = raw.slice(rawPathStart).split(/[?#]/)[0];
    if (rawPath.split('/').some((s) => s === '..' || s === '.')) {
      return reject('path_traversal', 'gitUrl path must not contain "." or ".." segments.');
    }
  }

  let url;
  try {
    url = new URL(raw);
  } catch {
    return reject('unparseable', 'gitUrl is not a valid URL.');
  }
  if (url.protocol !== 'https:') return reject('not_https', 'gitUrl must use the https scheme.');
  // Credentials in the URL would be written into .git/config inside the temp
  // clone and echoed back in any error we surface.
  if (url.username || url.password) return reject('credentials_in_url', 'gitUrl must not embed credentials.');
  if (!url.hostname) return reject('no_host', 'gitUrl has no host.');
  // A non-default port is how an SSRF probe reaches an internal service.
  if (url.port && url.port !== '443') return reject('non_default_port', 'Only the default https port is accepted.');
  if (url.search || url.hash) return reject('query_or_fragment', 'gitUrl must not carry a query string or fragment.');
  if (isBlockedHost(url.hostname)) {
    return reject('blocked_host', 'That host is not allowed (loopback, private, or link-local address).');
  }

  const allowed = envAllowedHosts();
  const host = url.hostname.toLowerCase();
  if (allowed && !allowed.includes(host)) {
    return reject('host_not_allowed', `Host ${host} is not in WORKSPACE_ALLOWED_GIT_HOSTS.`);
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return reject('no_path', 'gitUrl must include a repository path.');
  // "." and ".." would let a crafted path walk the remote's namespace and make
  // the derived display name nonsense.
  if (segments.some((s) => s === '.' || s === '..')) return reject('path_traversal', 'gitUrl path must not contain "." or ".." segments.');

  const repoName = segments[segments.length - 1].replace(/\.git$/i, '') || host;
  return { ok: true, url: url.toString(), host, repoName };
}

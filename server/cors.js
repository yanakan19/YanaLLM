// Cross-origin access control for the JSON + SSE API.
//
// WHY THIS EXISTS
// ---------------
// public/embed.html is a single self-contained page an operator can host
// anywhere — their own site, a static bucket, a laptop. It talks to the
// YanaLLM *server's* API (which holds the FreeLLMAPI key server-side); the
// router key never reaches a browser. For that page to work from another
// origin the server has to opt that origin in, and this module is that opt-in.
//
// THE RULES, AND WHY
// ------------------
//  1. DEFAULT CLOSED. With no configuration this middleware is a NO-OP: not a
//     single CORS header is emitted and OPTIONS is not intercepted, so an
//     existing deployment behaves exactly as it did before this file existed
//     (same-origin only, enforced by the browser). "Off" must mean *inert*,
//     not "on with an empty list", because an empty list that later grows a
//     wildcard by accident is the whole class of bug this avoids.
//  2. NEVER `Access-Control-Allow-Origin: *`. /api/chat spends real upstream
//     quota on a shared free-tier router. A wildcard means every page on the
//     internet can spend it. An explicit exact-match allowlist only.
//  3. NEVER `Access-Control-Allow-Credentials`. The app uses no cookies and no
//     auth header, so echoing credentials back would add risk and buy nothing.
//     Its absence is also what keeps rule 2's failure mode from being fatal.
//  4. `Vary: Origin` on every response the middleware touches. Without it a
//     shared cache can hand an allowed origin's response (with its ACAO
//     header) to a disallowed one.
//  5. Exact origin strings, compared as scheme://host[:port]. No suffix
//     matching, no regex, no "*.example.com" — a suffix match on
//     `evil-example.com` is a classic bypass and the value of this list is
//     that it is boring.
//
// THE `null` ORIGIN (file://)
// ---------------------------
// A page opened straight off disk sends `Origin: null`. So does a sandboxed
// iframe, a data: URL, and a redirect chain that lost its origin. Allowing
// `null` therefore does NOT mean "allow my laptop" — it means "allow every
// opaque origin on the internet to spend this deployment's quota". That is a
// real decision with a real cost, so it is its own env var
// (CORS_ALLOW_NULL_ORIGIN), it is off by default, and it is never implied by
// anything in CORS_ALLOWED_ORIGINS. Listing the literal string "null" in the
// allowlist is rejected for the same reason: it would make the dangerous case
// look like an ordinary entry.

/** Methods the API actually serves. No PUT/DELETE anywhere in this app. */
const ALLOWED_METHODS = 'GET, POST, OPTIONS';

/**
 * Request headers a cross-origin caller may send. Content-Type covers the
 * JSON bodies; Accept covers `text/event-stream` on the SSE endpoint. Nothing
 * else — an allowlist here is one more thing an attacker cannot smuggle.
 */
const ALLOWED_HEADERS = 'Content-Type, Accept';

/**
 * Response headers a cross-origin caller may READ. Without this the browser
 * hides them, and the embed page needs Retry-After to say "try again in 12s"
 * instead of a bare 429.
 */
const EXPOSED_HEADERS = 'Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining';

/** Preflight cache lifetime. 10 minutes: long enough to matter, short enough
 *  that removing an origin from the allowlist takes effect promptly. */
const MAX_AGE_SECONDS = 600;

/**
 * Normalise one configured entry to a comparable origin string, or null when
 * it is unusable. Accepts a full URL and keeps only its origin, so both
 * `https://example.com` and `https://example.com/embed.html` configure the
 * same thing — an operator pasting the page's URL is the expected mistake.
 */
export function normalizeOrigin(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Rule 2 and the null-origin note above: both are refused here rather than
  // silently dropped, so parseAllowedOrigins can tell the operator why.
  if (trimmed === '*' || trimmed === 'null') return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // `new URL` already lowercases scheme and host and drops a default port.
  return url.origin;
}

/**
 * Parse CORS_ALLOWED_ORIGINS. Returns { origins, rejected } — `rejected`
 * carries the entries that were thrown out so the caller can warn about a
 * typo'd allowlist rather than leaving the operator to debug a silent block.
 */
export function parseAllowedOrigins(raw) {
  const origins = [];
  const rejected = [];
  for (const part of String(raw ?? '').split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const normalized = normalizeOrigin(entry);
    if (!normalized) {
      rejected.push(entry);
      continue;
    }
    if (!origins.includes(normalized)) origins.push(normalized);
  }
  return { origins, rejected };
}

/** Parse a boolean env var strictly: only the literal "true" turns it on. */
export function parseBooleanEnv(raw) {
  return String(raw ?? '').trim().toLowerCase() === 'true';
}

/**
 * Build the middleware.
 *
 * @param {object}   options
 * @param {string[]} options.origins          exact origins to allow
 * @param {boolean}  options.allowNullOrigin  allow `Origin: null` (file://)
 * @param {string}   options.pathPrefix       only guard this prefix ('/api/')
 *
 * Returns a middleware with `.enabled` and `.origins` attached for tests and
 * for the boot log.
 */
export function createCorsMiddleware({ origins = [], allowNullOrigin = false, pathPrefix = '/api/' } = {}) {
  const allowed = new Set(origins);
  const enabled = allowed.size > 0 || allowNullOrigin;

  const middleware = (req, res, next) => {
    // Rule 1: inert when unconfigured. Not even Vary.
    if (!enabled) return next();

    // Same-origin requests and non-browser callers (curl, health checks) send
    // no Origin at all. They were never subject to CORS and must not start
    // being rejected by it.
    const origin = req.headers.origin;
    if (origin === undefined) return next();

    // Only the API is guarded. The static site is served to whoever asks for
    // it already; it is the quota-spending endpoints that need the gate.
    if (!req.path.startsWith(pathPrefix)) return next();

    // Rule 4. Set before the allow/deny branch so a denial is cached per-origin
    // too.
    res.setHeader('Vary', 'Origin');

    const permitted = origin === 'null' ? allowNullOrigin : allowed.has(origin);

    if (!permitted) {
      // A preflight gets an explicit 403 rather than being allowed to fall
      // through to the 404 handler: the browser blocks it either way, but an
      // operator running `curl -X OPTIONS` gets a diagnosis instead of a
      // riddle. A non-preflight request is left alone — omitting the ACAO
      // header is already what stops the page from reading the response, and
      // 403ing it would break same-site tooling that sets an Origin header.
      if (req.method === 'OPTIONS') {
        return res.status(403).json({
          error: 'cors_origin_not_allowed',
          message: `Origin ${origin} is not in CORS_ALLOWED_ORIGINS.`,
        });
      }
      return next();
    }

    // Echo the exact origin — never `*` (rule 2). For the opaque case the
    // echoed value is the literal string `null`, which is what the spec wants.
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
    // Deliberately no Access-Control-Allow-Credentials (rule 3).

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS);
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
      res.setHeader('Access-Control-Max-Age', String(MAX_AGE_SECONDS));
      // 204 and no body: the preflight is answered here and never reaches a
      // route, a rate limiter or the JSON body parser.
      return res.status(204).end();
    }

    return next();
  };

  middleware.enabled = enabled;
  middleware.origins = [...allowed];
  middleware.allowNullOrigin = allowNullOrigin;
  return middleware;
}

/** Build the middleware straight from an env bag (process.env in production). */
export function corsFromEnv(env = process.env, { warn = console.warn } = {}) {
  const { origins, rejected } = parseAllowedOrigins(env.CORS_ALLOWED_ORIGINS);
  const allowNullOrigin = parseBooleanEnv(env.CORS_ALLOW_NULL_ORIGIN);
  if (rejected.length > 0) {
    warn(
      `[cors] ignoring unusable CORS_ALLOWED_ORIGINS entr${rejected.length === 1 ? 'y' : 'ies'}: ${rejected.join(', ')}. ` +
        'Each entry must be an absolute http(s) origin; "*" and "null" are refused on purpose ' +
        '(see server/cors.js, and CORS_ALLOW_NULL_ORIGIN for the file:// case).',
    );
  }
  return createCorsMiddleware({ origins, allowNullOrigin });
}

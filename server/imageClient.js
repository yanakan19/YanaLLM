// Image generation against the same self-hosted FreeLLMAPI router the council
// talks to, via its OpenAI-compatible POST /v1/images/generations.
//
// Deliberately a SIBLING of freellmapiClient.js rather than a function inside
// it: the chat path pins a concrete catalog model and fans out, this path is a
// single routed request with a much longer deadline, a byte budget, and a
// response shape (b64_json | url) that has nothing in common with a chat
// completion. It reuses that module's error taxonomy and classifiers wholesale
// so callers only ever branch on one set of codes.

import { ErrorCodes, classifyHttpStatus, classifyThrownError, isRetryable } from './freellmapiClient.js';

// Image generation is far slower than a chat completion — a free-tier media
// provider taking 40s is normal, where a 40s chat completion is a hang. Its own
// constant, so raising it cannot silently stretch the council's fan-out budget.
export const IMAGE_TIMEOUT_MS = (Number(process.env.IMAGE_TIMEOUT_SECONDS) || 60) * 1000;

// Hard ceiling on the decoded image we are willing to hold in memory and then
// inline into a JSON response as a data URL. A data URL costs ~4/3 of this on
// the wire, and the browser holds another copy, so this is not a generous knob.
export const MAX_IMAGE_BYTES = Number(process.env.MAX_IMAGE_BYTES) || 6 * 1024 * 1024;

// The router's JSON envelope carries the image base64-inflated (4/3) plus
// framing. Anything past this and we stop reading rather than buffer it.
const bodyBudget = (maxBytes) => Math.ceil(maxBytes * 1.4) + 4096;

// "auto" lets the router pick whichever media-capable provider it currently
// has a working key for — which is the whole point of routing. Operators who
// know exactly which model they want pin it with IMAGE_MODEL.
export const DEFAULT_IMAGE_MODEL = process.env.IMAGE_MODEL || 'auto';

// Optional passthrough; omitted from the request entirely when unset, because
// providers disagree on which sizes they accept and a wrong one is a 400.
export const DEFAULT_IMAGE_SIZE = process.env.IMAGE_SIZE || '';

/**
 * The chat taxonomy plus the two failures only image generation can have.
 * Spread rather than redefined so `ErrorCodes.TIMEOUT` and
 * `ImageErrorCodes.TIMEOUT` are the same string forever.
 *
 * - NO_IMAGE_MODEL   the router has no media-capable provider it can route to
 * - IMAGE_TOO_LARGE  the response (or the image in it) blew the byte budget
 */
export const ImageErrorCodes = Object.freeze({
  ...ErrorCodes,
  NO_IMAGE_MODEL: 'no_image_model',
  IMAGE_TOO_LARGE: 'image_too_large',
});

const MIME_BY_MAGIC = [
  { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
  { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { mime: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] },
  { mime: 'image/webp', bytes: [0x52, 0x49, 0x46, 0x46] }, // RIFF; WEBP checked below
];

const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/**
 * Identifies an image by magic bytes rather than trusting a provider-supplied
 * content type. Returns null when the bytes are not a format we will inline —
 * the caller treats that as a malformed response, so an SVG or an HTML error
 * page can never reach the browser inside an `<img src="data:…">`.
 */
export function sniffImageMime(buf) {
  if (!buf || buf.length < 4) return null;
  for (const { mime, bytes } of MIME_BY_MAGIC) {
    if (bytes.every((b, i) => buf[i] === b)) {
      if (mime === 'image/webp') {
        return buf.length >= 12 && buf.toString('ascii', 8, 12) === 'WEBP' ? mime : null;
      }
      return mime;
    }
  }
  return null;
}

/**
 * Router/provider error text is never shown to a user verbatim — it can carry
 * a key, an internal hostname, or a stack. This keeps just enough for a server
 * log line. The HTTP layer wraps it again in a fixed friendly message; this is
 * the inner of the two layers, not the only one.
 */
export function sanitizeUpstreamMessage(text) {
  return String(text ?? '')
    .replace(/(?:sk|freellmapi|gsk|key)[-_][A-Za-z0-9_-]{4,}/gi, '[redacted-key]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

// Shapes a router uses to say "nothing here can make an image" while still
// answering with a normal HTTP error. Matched against the response body only
// after the status has already narrowed it to a 4xx/5xx.
const NO_MODEL_BODY_RE =
  /\bno\s+(?:\w+\s+){0,3}(?:provider|providers|model|models|key|keys)\b|\bnot\s+supported\b|\bunsupported\b|\bno\s+(?:image|media)\b|\bimage\s+generation\s+(?:is\s+)?(?:not|un)\w*/i;

/**
 * Image-aware status classification. A 404 or 501 on this endpoint means the
 * router could not route the request to anything, which for a media call is
 * always "you have no image provider", never "you typed the URL wrong" — the
 * URL is ours. Otherwise it defers to the chat classifier, upgrading a 4xx/5xx
 * whose body says so to NO_IMAGE_MODEL.
 */
export function classifyImageHttpStatus(status, body = '') {
  if (status === 404 || status === 501) return ImageErrorCodes.NO_IMAGE_MODEL;
  const base = classifyHttpStatus(status);
  if (
    (base === ErrorCodes.BAD_REQUEST || base === ErrorCodes.UPSTREAM_ERROR) &&
    NO_MODEL_BODY_RE.test(String(body))
  ) {
    return ImageErrorCodes.NO_IMAGE_MODEL;
  }
  return base;
}

function tagged(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Pulls the first usable entry out of any of the envelope shapes we accept. */
function findImageEntry(data) {
  const candidates = [
    ...(Array.isArray(data?.data) ? data.data : []),
    ...(Array.isArray(data?.images) ? data.images : []),
    data, // some routers answer with a bare { b64_json } / { url }
  ];
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    if (typeof c.b64_json === 'string' && c.b64_json.trim()) return { b64: c.b64_json.trim() };
    if (typeof c.url === 'string' && c.url.trim()) return { url: c.url.trim() };
  }
  return null;
}

const BASE64_RE = /^[A-Za-z0-9+/\s]+={0,2}$/;

/** base64 -> { dataUrl, mimeType, bytes }, or throws a tagged error. */
function decodeBase64Image(b64, maxBytes) {
  const cleaned = b64.replace(/^data:[^,]*,/, '');
  if (!BASE64_RE.test(cleaned)) {
    throw tagged(ImageErrorCodes.MALFORMED_RESPONSE, 'b64_json was not valid base64');
  }
  // 4 base64 chars per 3 bytes — reject before allocating the buffer.
  if ((cleaned.replace(/\s/g, '').length * 3) / 4 > maxBytes) {
    throw tagged(ImageErrorCodes.IMAGE_TOO_LARGE, `image exceeds ${maxBytes} bytes`);
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.length === 0) throw tagged(ImageErrorCodes.MALFORMED_RESPONSE, 'b64_json decoded to nothing');
  if (buf.length > maxBytes) throw tagged(ImageErrorCodes.IMAGE_TOO_LARGE, `image exceeds ${maxBytes} bytes`);

  const mimeType = sniffImageMime(buf);
  if (!mimeType || !ALLOWED_MIME.has(mimeType)) {
    throw tagged(ImageErrorCodes.MALFORMED_RESPONSE, 'response payload was not a recognised image format');
  }
  return { dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`, mimeType, bytes: buf.length };
}

/**
 * Fetches a hosted image the router handed back and inlines it. Only http(s)
 * is followed: the URL comes from our own configured router, but a blanket
 * "fetch whatever string arrives" would turn a compromised or buggy router
 * into an SSRF primitive against file:// and friends.
 */
async function fetchUrlImage(url, { signal, maxBytes }) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw tagged(ImageErrorCodes.MALFORMED_RESPONSE, 'image url was not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw tagged(ImageErrorCodes.MALFORMED_RESPONSE, `refusing to fetch image over ${parsed.protocol}`);
  }

  const res = await fetch(parsed.toString(), { signal });
  if (!res.ok) {
    throw tagged(classifyHttpStatus(res.status), `image url returned HTTP ${res.status}`);
  }
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw tagged(ImageErrorCodes.IMAGE_TOO_LARGE, `image exceeds ${maxBytes} bytes`);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw tagged(ImageErrorCodes.IMAGE_TOO_LARGE, `image exceeds ${maxBytes} bytes`);
  if (buf.length === 0) throw tagged(ImageErrorCodes.MALFORMED_RESPONSE, 'image url returned an empty body');

  const mimeType = sniffImageMime(buf);
  if (!mimeType || !ALLOWED_MIME.has(mimeType)) {
    throw tagged(ImageErrorCodes.MALFORMED_RESPONSE, 'image url did not return a recognised image format');
  }
  return { dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`, mimeType, bytes: buf.length };
}

/**
 * One routed image request. There is no council here on purpose: a fan-out
 * would multiply the scarcest quota in the whole system (free-tier media
 * models) by N for a result that cannot be ranked by a text scorer anyway.
 *
 * Never throws — same errors-as-values contract as callAgentModel. Returns
 * { ok: true, model, dataUrl, mimeType, bytes, routedVia, httpStatus, latencyMs }
 * or { ok: false, model, error, errorCode, retryable, httpStatus?, latencyMs }.
 * `error` is sanitised for a server log; it is NOT a user-facing string.
 */
export async function generateImage({
  baseUrl,
  apiKey,
  prompt,
  model = DEFAULT_IMAGE_MODEL,
  size = DEFAULT_IMAGE_SIZE,
  timeoutMs = IMAGE_TIMEOUT_MS,
  maxBytes = MAX_IMAGE_BYTES,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  let httpStatus;

  try {
    const res = await fetch(`${String(baseUrl).replace(/\/$/, '')}/v1/images/generations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        prompt,
        n: 1,
        response_format: 'b64_json', // a hint, not a guarantee — url is handled too
        ...(size ? { size } : {}),
      }),
      signal: controller.signal,
    });
    httpStatus = res.status;

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw tagged(classifyImageHttpStatus(res.status, body), `HTTP ${res.status}: ${sanitizeUpstreamMessage(body)}`);
    }

    const budget = bodyBudget(maxBytes);
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > budget) {
      throw tagged(ImageErrorCodes.IMAGE_TOO_LARGE, `response body exceeds ${budget} bytes`);
    }

    const text = await res.text();
    if (text.length > budget) {
      throw tagged(ImageErrorCodes.IMAGE_TOO_LARGE, `response body exceeds ${budget} bytes`);
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw tagged(ImageErrorCodes.MALFORMED_RESPONSE, 'response body was not valid JSON');
    }

    const entry = findImageEntry(data);
    if (!entry) {
      throw tagged(ImageErrorCodes.MALFORMED_RESPONSE, 'response carried no b64_json or url image entry');
    }

    const image = entry.b64
      ? decodeBase64Image(entry.b64, maxBytes)
      : entry.url.startsWith('data:')
        ? decodeBase64Image(entry.url, maxBytes)
        : await fetchUrlImage(entry.url, { signal: controller.signal, maxBytes });

    return {
      ok: true,
      model,
      ...image,
      routedVia: res.headers.get('x-routed-via') ?? model,
      httpStatus,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    const errorCode = classifyThrownError(err);
    const error =
      errorCode === ErrorCodes.TIMEOUT && err?.name === 'AbortError'
        ? `timed out after ${timeoutMs}ms`
        : sanitizeUpstreamMessage(err?.message ?? err);
    return {
      ok: false,
      model,
      error,
      errorCode,
      retryable: isRetryable(errorCode),
      ...(httpStatus === undefined ? {} : { httpStatus }),
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The ONLY place a failed image generation becomes something a user reads.
 * Every branch returns a fixed string — nothing from the router, the provider,
 * or the thrown error is interpolated in. The internal `errorCode` rides along
 * so an operator can correlate with the server log without the message itself
 * carrying upstream text.
 *
 * Kept pure and exported so the mapping is unit-testable without a server.
 */
export function describeImageFailure(errorCode) {
  switch (errorCode) {
    case ImageErrorCodes.NO_IMAGE_MODEL:
      return {
        status: 503,
        body: {
          error: 'no_image_model',
          message:
            'No image model is available on the router right now. Image generation needs at least one media-capable provider key configured in FreeLLMAPI — see the README.',
        },
      };
    case ImageErrorCodes.AUTH_FAILURE:
      return {
        status: 502,
        body: {
          error: 'image_auth_failure',
          message: 'The router rejected this app’s key for image generation. That is a server configuration problem, not something you did.',
        },
      };
    case ImageErrorCodes.RATE_LIMITED:
      return {
        status: 429,
        body: {
          error: 'image_quota_exhausted',
          message: 'The free-tier image quota is exhausted for now. Try again later — quotas reset on the provider’s own schedule.',
        },
      };
    case ImageErrorCodes.TIMEOUT:
      return {
        status: 504,
        body: {
          error: 'image_timeout',
          message: 'The image took too long to generate and the request was given up on. Free-tier image models are slow and often busy — try again.',
        },
      };
    case ImageErrorCodes.NETWORK_ERROR:
    case ImageErrorCodes.UPSTREAM_ERROR:
      return {
        status: 502,
        body: {
          error: 'image_upstream_error',
          message: 'The image router could not be reached or failed while generating. Try again in a moment.',
        },
      };
    case ImageErrorCodes.BAD_REQUEST:
      return {
        status: 400,
        body: {
          error: 'image_rejected',
          message: 'The image model rejected that prompt. Try rephrasing it, or making it shorter and more concrete.',
        },
      };
    case ImageErrorCodes.IMAGE_TOO_LARGE:
      return {
        status: 502,
        body: {
          error: 'image_too_large',
          message: 'The generated image was larger than this server will serve inline. Try a smaller size.',
        },
      };
    default:
      return {
        status: 502,
        body: {
          error: 'image_failed',
          message: 'The image could not be generated. Try again, or rephrase the prompt.',
        },
      };
  }
}

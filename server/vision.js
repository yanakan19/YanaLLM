// Image (vision) support for the council.
//
// Two problems live here, and they are different problems:
//
//   1. ACCEPTING images from the browser safely — what a data URL must look
//      like, and how big it is allowed to get. A council run fans one message
//      out to every panel member, so an image is paid for N times over; the
//      caps below are deliberately tight and are the same numbers FreeLLMAPI's
//      own Playground uses (client/src/lib/attachments.ts).
//
//   2. Working out WHICH panel members can actually see an image. This is the
//      honest part: the router's GET /v1/models does NOT advertise vision
//      capability today (it emits id/name/owned_by/context_window/available/
//      supported_parameters and nothing else — see FreeLLMAPI
//      server/src/routes/proxy.ts). So capability is resolved in three tiers,
//      most trustworthy first:
//
//        a. VISION_MODELS env override — the operator's word, always wins.
//        b. Explicit metadata on the catalog row, probed defensively across
//           every spelling relays are known to use (vision / supports_vision /
//           multimodal / modalities / input_modalities / architecture.*).
//        c. Failing both, inference from the model id against the same rules
//           FreeLLMAPI's own vision seeding uses (migrateModelsV16Vision).
//
//      Tier (c) is a heuristic and is treated as one: it is conservative (a
//      false negative is a clear error message, a false positive is an image
//      posted to a model that chokes on it), and the README says so out loud.

/** Longest edge, in pixels, the browser downscales an attached image to. */
export const MAX_IMAGE_EDGE = 1024;
/** Decoded size cap for ONE image, ~1.2 MB. Base64 inflates this ~33% on the wire. */
export const MAX_IMAGE_BYTES = 1_200_000;
/** Decoded size cap for ALL images on a single message. */
export const MAX_TOTAL_IMAGE_BYTES = 3_000_000;
/** Images allowed on a single message. Each one is re-sent per panel member. */
export const MAX_IMAGES_PER_MESSAGE = 4;
/** Image formats a panel member can be expected to decode. */
export const ALLOWED_IMAGE_MIME_TYPES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
/** Sent for the user when they attach an image but type nothing. */
export const DEFAULT_IMAGE_PROMPT = 'Describe this image.';

/**
 * How long a resolved vision-capability set is reused. Same reasoning as
 * ROUTER_HEALTH_TTL_MS in server/index.js: the router is a SHARED resource, and
 * re-listing its whole catalog on every message with an image would be a steady
 * background load for an answer that changes only when the operator adds or
 * removes a provider.
 */
export const VISION_CAPABILITY_TTL_MS = Number(process.env.VISION_CAPABILITY_TTL_MS) || 300_000;

/** Deadline for the catalog listing. Short — a hung router must not stall a run. */
export const CATALOG_TIMEOUT_MS = Number(process.env.VISION_CATALOG_TIMEOUT_MS) || 5000;

/* --------------------------------------------------------- data URL parsing */

const DATA_URL_RE = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i;

/**
 * Splits a base64 data URL into `{ mimeType, base64 }`, or returns null when it
 * is not one. Only base64 data URLs are accepted: a remote http(s) image URL
 * would make the server (and every provider behind the router) fetch an
 * attacker-chosen address, which is not a door this app needs open.
 */
export function parseDataUrl(value) {
  if (typeof value !== 'string') return null;
  const match = DATA_URL_RE.exec(value.trim());
  if (!match) return null;
  return { mimeType: match[1].toLowerCase(), base64: match[3].replace(/\s+/g, '') };
}

/** Decoded byte size of a base64 payload, accounting for `=` padding. */
export function base64Bytes(base64) {
  const clean = base64.replace(/\s+/g, '');
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** Decoded byte size of a data URL, or 0 if it is not a parseable one. */
export function dataUrlBytes(value) {
  const parsed = parseDataUrl(value);
  return parsed ? base64Bytes(parsed.base64) : 0;
}

/** Human-friendly byte count for error messages. */
export function formatBytes(bytes) {
  if (bytes >= 1_000_000) return `${Math.round(bytes / 100_000) / 10} MB`;
  return `${Math.round(bytes / 1000)} KB`;
}

/**
 * Validates the `images` field of a chat request. Returns `{ images }` (a
 * possibly-empty array of normalised data URLs) or `{ error: { status, body } }`
 * describing the 4xx to send. Pure — unit-testable without a server.
 */
export function validateImages(raw) {
  if (raw === undefined || raw === null) return { images: [] };
  if (!Array.isArray(raw)) {
    return {
      error: {
        status: 400,
        body: { error: 'invalid_images', message: 'images must be an array of base64 data URLs.' },
      },
    };
  }
  if (raw.length === 0) return { images: [] };
  if (raw.length > MAX_IMAGES_PER_MESSAGE) {
    return {
      error: {
        status: 413,
        body: {
          error: 'too_many_images',
          message: `At most ${MAX_IMAGES_PER_MESSAGE} images per message (got ${raw.length}).`,
        },
      },
    };
  }

  const images = [];
  let total = 0;
  for (const [i, entry] of raw.entries()) {
    const parsed = parseDataUrl(entry);
    if (!parsed) {
      return {
        error: {
          status: 400,
          body: {
            error: 'invalid_image',
            message: `Image ${i + 1} is not a base64 data URL (expected "data:image/png;base64,…").`,
          },
        },
      };
    }
    if (!ALLOWED_IMAGE_MIME_TYPES.includes(parsed.mimeType)) {
      return {
        error: {
          status: 415,
          body: {
            error: 'unsupported_image_type',
            message: `Image ${i + 1} is ${parsed.mimeType}; supported types are ${ALLOWED_IMAGE_MIME_TYPES.join(', ')}.`,
          },
        },
      };
    }
    const bytes = base64Bytes(parsed.base64);
    if (bytes === 0) {
      return {
        error: {
          status: 400,
          body: { error: 'invalid_image', message: `Image ${i + 1} has no image data.` },
        },
      };
    }
    if (bytes > MAX_IMAGE_BYTES) {
      return {
        error: {
          status: 413,
          body: {
            error: 'image_too_large',
            message: `Image ${i + 1} is ${formatBytes(bytes)}; the per-image limit is ${formatBytes(MAX_IMAGE_BYTES)}.`,
          },
        },
      };
    }
    total += bytes;
    if (total > MAX_TOTAL_IMAGE_BYTES) {
      return {
        error: {
          status: 413,
          body: {
            error: 'images_too_large',
            message: `Attached images total ${formatBytes(total)}; the limit for one message is ${formatBytes(MAX_TOTAL_IMAGE_BYTES)}.`,
          },
        },
      };
    }
    images.push(`data:${parsed.mimeType};base64,${parsed.base64}`);
  }

  return { images };
}

/* ---------------------------------------------------- capability detection */

/**
 * Id/name substrings for model families that are genuinely multimodal. Mirrors
 * FreeLLMAPI's own rule-based vision seeding (migrateModelsV16Vision in
 * server/src/db/migrations/…legacy_baseline.ts) plus the vision-named Cohere
 * models the catalog carries. Rules, not a pinned id list, because catalog ids
 * churn — `gemini-2.5-flash` becomes `gemini-3-flash` and a list goes stale.
 *
 * Only consulted when the catalog row says nothing explicit.
 */
export const VISION_ID_PATTERNS = Object.freeze([
  'gemini',
  'llama-4',
  'scout',
  'maverick',
  'gpt-4o',
  'gpt-4.1',
  'gpt-5',
  'glm-4.6v',
  'glm-4v',
  'nemotron-nano-12b-v2-vl',
  'aya-vision',
  'command-a-vision',
  'pixtral',
  'llava',
  'moondream',
  'internvl',
  '-vl',
  'vision',
]);

/** Families whose ids read as vision but are not — checked before the patterns. */
const VISION_ID_EXCLUSIONS = Object.freeze(['embed', 'rerank', 'guard', 'moderation', 'tts', 'whisper']);

/** Heuristic tier (c): does this model id look like a vision model? */
export function inferVisionFromId(id) {
  const text = String(id ?? '').toLowerCase();
  if (!text) return false;
  if (VISION_ID_EXCLUSIONS.some((bad) => text.includes(bad))) return false;
  return VISION_ID_PATTERNS.some((pattern) => text.includes(pattern));
}

const VISION_FLAG_KEYS = ['vision', 'supports_vision', 'supportsVision', 'image_input', 'multimodal'];
const MODALITY_KEYS = ['modalities', 'input_modalities', 'inputModalities', 'modality'];
const VISION_MODALITIES = ['image', 'vision', 'image-input'];

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * Image input out of a modality array (["text","image"]) or a modality string
 * ("text+image->text", where only the input side counts). Returns undefined
 * when the row carries no modality information at all.
 */
function modalityVision(record) {
  for (const key of MODALITY_KEYS) {
    const value = record[key];
    if (Array.isArray(value)) {
      return value.some((m) => VISION_MODALITIES.includes(String(m).toLowerCase()));
    }
    if (typeof value === 'string' && value.trim()) {
      const input = value.toLowerCase().split('->')[0];
      return VISION_MODALITIES.some((m) => input.includes(m));
    }
  }
  return undefined;
}

/**
 * Tier (b): explicit vision capability declared by a catalog row, or undefined
 * when the row is silent. Probes every spelling defensively — the body shape of
 * GET /v1/models is not a contract we control, and a router that starts
 * advertising capability should be believed the moment it does.
 */
export function visionFromMetadata(row) {
  const record = asRecord(row);
  if (!record) return undefined;

  for (const key of VISION_FLAG_KEYS) {
    if (typeof record[key] === 'boolean') return record[key];
  }

  const top = modalityVision(record);
  if (top !== undefined) return top;

  // OpenRouter keeps the real signal one level down, under `architecture`.
  const architecture = asRecord(record.architecture);
  if (architecture) {
    const nested = modalityVision(architecture);
    if (nested !== undefined) return nested;
  }

  // A few relays advertise it as a supported parameter / capability list.
  for (const key of ['supported_parameters', 'supportedParameters', 'capabilities', 'features']) {
    const value = record[key];
    if (!Array.isArray(value)) continue;
    if (value.some((p) => VISION_MODALITIES.includes(String(p).toLowerCase()))) return true;
  }

  return undefined;
}

/**
 * Vision verdict for one catalog row (or a bare id string), plus how it was
 * reached — `metadata` when the router said so, `inference` when we guessed
 * from the id. The `how` is surfaced to the user so a heuristic never
 * masquerades as a fact.
 */
export function classifyModelVision(rowOrId) {
  const record = asRecord(rowOrId);
  const id = record ? String(record.id ?? record.model ?? record.name ?? '') : String(rowOrId ?? '');
  const declared = visionFromMetadata(record);
  if (declared !== undefined) return { id, vision: declared, how: 'metadata' };
  return { id, vision: inferVisionFromId(id), how: 'inference' };
}

/**
 * Normalises whatever GET /v1/models returned into a Map of id -> row. Accepts
 * the OpenAI `{ data: [...] }` envelope, a `{ models: [...] }` one, or a bare
 * array — the same three shapes scripts/generate-agents.mjs tolerates.
 */
export function indexCatalog(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];
  const byId = new Map();
  for (const row of rows) {
    if (typeof row === 'string' && row.trim()) {
      byId.set(row.trim(), { id: row.trim() });
      continue;
    }
    const record = asRecord(row);
    const id = typeof record?.id === 'string' ? record.id.trim() : '';
    if (id) byId.set(id, record);
  }
  return byId;
}

/** Parses the VISION_MODELS env override into a Set, or null when unset. */
export function parseVisionOverride(raw = process.env.VISION_MODELS) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.length > 0 ? new Set(ids) : null;
}

/**
 * The vision-capable subset of a configured panel, in panel order.
 *
 * Returns `{ models, decisions, basis }` where `decisions` records the verdict
 * for EVERY panel member (so a caller can explain itself), and `basis` is the
 * weakest evidence any accepted model rests on: `override` > `metadata` >
 * `inference`.
 */
export function selectVisionModels(models, catalog = new Map(), override = null) {
  const decisions = models.map((model) => {
    if (override) {
      return { model, vision: override.has(model), how: 'override' };
    }
    const { vision, how } = classifyModelVision(catalog.get(model) ?? model);
    return { model, vision, how };
  });

  const accepted = decisions.filter((d) => d.vision);
  const basis = accepted.some((d) => d.how === 'inference')
    ? 'inference'
    : accepted.some((d) => d.how === 'metadata')
      ? 'metadata'
      : accepted.length > 0
        ? 'override'
        : 'none';

  return { models: accepted.map((d) => d.model), decisions, basis };
}

/* --------------------------------------------------------- cached resolution */

let capabilityCache = null; // { key, resolvedAt, value }
let capabilityInFlight = null;

/** Test seam: drop the memoised capability set. */
export function resetVisionCapabilityCache() {
  capabilityCache = null;
  capabilityInFlight = null;
}

/**
 * Resolves the vision-capable panel members, memoised for
 * VISION_CAPABILITY_TTL_MS and keyed on the router target + panel, so a
 * reconfigured router or a regenerated agents.json is never judged by a stale
 * answer. Concurrent callers share one in-flight catalog listing.
 *
 * `listModels` is injected (server/freellmapiClient.js supplies the real one)
 * to keep this module free of transport concerns and easy to test.
 *
 * A catalog listing that fails is NOT fatal: capability then falls back to id
 * inference alone, and `catalogError` says so. Refusing every image because the
 * catalog was briefly unreachable would be worse than answering with the
 * models whose names we already recognise.
 */
export async function resolveVisionModels({ baseUrl, apiKey, models, listModels, now = Date.now() }) {
  const override = parseVisionOverride();
  const key = `${baseUrl ?? ''}|${models.join(',')}|${override ? [...override].sort().join(',') : ''}`;

  if (capabilityCache && capabilityCache.key === key && now - capabilityCache.resolvedAt < VISION_CAPABILITY_TTL_MS) {
    return capabilityCache.value;
  }

  // The operator's explicit list needs no catalog at all.
  if (override) {
    const value = selectVisionModels(models, new Map(), override);
    capabilityCache = { key, resolvedAt: now, value };
    return value;
  }

  if (capabilityInFlight) return capabilityInFlight;

  capabilityInFlight = (async () => {
    const listing = await listModels({ baseUrl, apiKey });
    const catalog = listing?.ok ? indexCatalog(listing.payload) : new Map();
    const value = {
      ...selectVisionModels(models, catalog, null),
      ...(listing?.ok ? {} : { catalogError: listing?.error ?? 'the model catalog could not be read' }),
    };
    capabilityCache = { key, resolvedAt: Date.now(), value };
    return value;
  })().finally(() => {
    capabilityInFlight = null;
  });

  return capabilityInFlight;
}

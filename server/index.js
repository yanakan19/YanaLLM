import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { runCouncil } from './council.js';
// SEAM (feat/synth): both features live entirely in their own modules; this
// file only routes to them.
import { runSynthesis, SYNTHESIS_ENABLED_BY_DEFAULT, SYNTHESIS_TOP_N, JUDGE_MODEL } from './synthesis.js';
import { runFast, FAST_MODEL } from './fastMode.js';
import { createRateLimiter } from './rateLimit.js';
import { resolveTrustProxy, resolveClientIpHeader, resolveClientIp } from './clientIp.js';
import { probeRouter, listModels } from './freellmapiClient.js';
import { assembleCouncilContext, allocateContextBudget } from './contextAssembly.js';
import { generateImage, describeImageFailure } from './imageClient.js';
import {
  CODE_LANGUAGE_IDS,
  codeLanguageCatalog,
  normalizeLanguage,
  buildCodeSystemPrompt,
  buildCodeContext,
} from './codeMode.js';
import { extractCodeBlocks, withFileNames } from './codeBlocks.js';
import { runDetection, bandFor, DETECTION_CAVEATS, STAGE3_MIN_WORDS } from './aiDetection.js';
import { NATURALNESS_WEIGHT } from './scoring.js';
import {
  buildRewriteContribution,
  buildRewriteQuestion,
  resolveRewriteSource,
  MAX_REWRITE_CHARS,
  MEANINGFUL_SOURCE_WORDS,
} from './rewriteMode.js';
import {
  NOTES_FORMAT_IDS,
  DEFAULT_NOTES_FORMAT,
  notesFormatCatalog,
  normalizeNotesFormat,
  buildNotesSystemPrompt,
  buildNotesContext,
} from './notesMode.js';
import { buildNotesDocument, UNINOTES_STYLE_URL } from './notesDoc.js';
import {
  validateImages,
  resolveVisionModels,
  DEFAULT_IMAGE_PROMPT,
  MAX_IMAGE_EDGE,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  ALLOWED_IMAGE_MIME_TYPES,
} from './vision.js';
// SEAM (feat/memory): conversation persistence. Everything it adds is opt-in
// per request — a body with no `conversationId` takes none of these paths and
// the bytes on the wire to the router are unchanged.
import { createConversationStore, deriveTitle } from './store/conversations.js';
import {
  buildHistoryContribution,
  HISTORY_BUDGET_CHARS,
  HISTORY_MAX_TURNS,
  HISTORY_MESSAGE_CHARS,
} from './history.js';
import { exportConversation, exportFilename, exportMimeType, EXPORT_FORMATS } from './conversationExport.js';
import { createUploadStore, UPLOAD_TTL_MS } from './uploadStore.js';
import { extractText, ALLOWED_EXTENSIONS, MAX_UPLOAD_BYTES, MAX_UPLOAD_FILES } from './fileExtract.js';
import { buildAttachmentContext, MAX_ATTACHMENT_PROMPT_CHARS } from './promptAttachments.js';
import { gatherWebContext, extractUrls, resolveSearchProvider, WEB_ACCESS_ENABLED } from './webRetrieval.js';
// Importing this module does NOT load Playwright: browserFetch.js imports it
// lazily, inside the call, and works out of the way when it is absent.
import { BROWSER_ENABLED, BROWSER_RENDER_BY_DEFAULT } from './browserFetch.js';
import { registry } from './workspace/registry.js';
// MERGE NOTE: feat/workspace and feat/files each export a MAX_UPLOAD_BYTES and
// they mean DIFFERENT things — a workspace archive (repo tarball) versus a
// single attached document. Aliased so neither silently becomes the other.
import { ingestFromGitUrl, ingestFromArchive, MAX_UPLOAD_BYTES as MAX_WORKSPACE_ARCHIVE_BYTES } from './workspace/ingest.js';
import { validateGitUrl } from './workspace/gitUrl.js';
import { sniffArchiveKind } from './workspace/archive.js';
import { buildChatAugmentation } from './workspace/chatContext.js';
import { distillSkill, estimateSkillBytes, SKILL_LIMITS } from './workspace/skills.js';
import { corsFromEnv } from './cors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const PORT = Number(process.env.PORT) || 4000;

// A council question fans out to every configured model, so an oversized
// prompt is multiplied by ~28 upstream calls. Cap it well before that.
const MAX_MESSAGE_CHARS = Number(process.env.MAX_MESSAGE_CHARS) || 4000;
// Big enough for MAX_TOTAL_IMAGE_BYTES of images once base64 has inflated them
// ~33%, plus the prompt and JSON overhead — the per-image and total caps in
// server/vision.js are the real limits, and they reject sooner with a message
// that names the offending image. A text-only deploy can safely dial this back.
const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || '6mb';
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 10;
const MAX_SKILLS_PER_CHAT = Number(process.env.MAX_SKILLS_PER_CHAT) || 4;

// Ingesting a repo spawns a git process and holds a temp checkout, so it gets
// its own, tighter bucket rather than sharing the council's.
const INGEST_RATE_LIMIT_MAX = Number(process.env.INGEST_RATE_LIMIT_MAX) || 5;

// Image generation gets its OWN caps, deliberately tighter than chat's.
// A council run is ~28 cheap text calls that any provider can serve; an image
// is one call to the scarcest thing on the router — free media models are few,
// slow, and the first quota to run dry. Sharing chat's 10/min would let one
// client drain the whole day's image budget in under a minute.
const MAX_IMAGE_PROMPT_CHARS = Number(process.env.MAX_IMAGE_PROMPT_CHARS) || 1000;
const IMAGE_RATE_LIMIT_WINDOW_MS = Number(process.env.IMAGE_RATE_LIMIT_WINDOW_MS) || 300_000;
const IMAGE_RATE_LIMIT_MAX = Number(process.env.IMAGE_RATE_LIMIT_MAX) || 3;

// Uploads get their own bucket, and a looser one: an upload costs a PDF
// parse, not 28 upstream model calls, and attaching a handful of files to
// one question must not eat the allowance for asking the question.
const UPLOAD_RATE_LIMIT_MAX = Number(process.env.UPLOAD_RATE_LIMIT_MAX) || 30;

const chatLimiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: RATE_LIMIT_MAX });
const imageLimiter = createRateLimiter({ windowMs: IMAGE_RATE_LIMIT_WINDOW_MS, max: IMAGE_RATE_LIMIT_MAX });
const uploadLimiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: UPLOAD_RATE_LIMIT_MAX });
// /api/skill runs a full council round, so it draws on the same budget as chat
// — a separate instance, but the same size, because the upstream cost is the same.
const skillLimiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: RATE_LIMIT_MAX });
const ingestLimiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: INGEST_RATE_LIMIT_MAX });
// /api/screen spends no upstream calls at all — it is regexes and one deflate
// — so it gets the loosest bucket of the lot. It still gets one: the work is
// CPU-bound in the same single process that has council runs to serve, and
// MAX_SCREEN_CHARS of text hashed through seven signals is not free.
const SCREEN_RATE_LIMIT_MAX = Number(process.env.SCREEN_RATE_LIMIT_MAX) || 60;
const screenLimiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: SCREEN_RATE_LIMIT_MAX });
// Conversation CRUD costs one small SQLite statement, not 28 model calls, and
// the sidebar polls it on every navigation — so it gets a loose bucket of its
// own rather than sharing chat's ten-per-minute.
const CONVERSATION_RATE_LIMIT_MAX = Number(process.env.CONVERSATION_RATE_LIMIT_MAX) || 120;
const conversationLimiter = createRateLimiter({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: CONVERSATION_RATE_LIMIT_MAX,
});
const MAX_SCREEN_CHARS = Number(process.env.MAX_SCREEN_CHARS) || MAX_REWRITE_CHARS;

/**
 * Test seam: empty EVERY limiter's bucket. The limiters are module-level
 * singletons, so without this one test's requests count against the next
 * one's allowance. Same role as resetRouterHealthCache below.
 *
 * MERGE NOTE: this is deliberately the ONE reset function — two feature
 * branches each exported their own covering only the limiters they knew
 * about, and a limiter left out of the reset causes cross-test bleed that
 * surfaces much later as an unrelated flake. If you add a limiter, add it here.
 */
export function resetRateLimiters() {
  for (const limiter of [
    chatLimiter,
    imageLimiter,
    uploadLimiter,
    skillLimiter,
    ingestLimiter,
    screenLimiter,
    conversationLimiter,
  ]) {
    limiter.reset?.();
  }
}

// Extracted text lives here, in memory, until its TTL elapses. See
// server/uploadStore.js for why nothing is written to disk.
export const uploadStore = createUploadStore();

// SEAM (feat/memory). Conversations are the ONE thing in this app that is
// meant to survive a redeploy, which is why this is SQLite on a volume while
// uploads/workspaces above are deliberately in-memory. Opening it never
// throws: with no DATA_DIR it degrades to an in-process database, and on a
// Node without node:sqlite it degrades to "disabled" and the app runs exactly
// as it did before this feature. See server/store/db.js and docs/MEMORY.md §8.
export const conversationStore = createConversationStore();

// multer with memoryStorage: files land in Buffers we extract from and drop,
// never in a temp directory. The byte cap is enforced by multer as the parts
// stream in, so an oversized upload is aborted mid-flight rather than after
// 10MB+ has already been buffered.
const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_UPLOAD_FILES, fields: 8, parts: MAX_UPLOAD_FILES + 8 },
}).array('files', MAX_UPLOAD_FILES);

// Behind a proxy (the Fly configs in deploy/fly put one in front), req.ip is
// the proxy's address unless express is told to trust it — which would collapse
// the per-IP rate limit into a single global bucket shared by every user. Off
// by default, because trusting X-Forwarded-For when nothing in front of us
// rewrites it lets a client spoof its IP straight past the limiter.
//
// On Fly.io set TRUST_PROXY=2. Fly's proxy appends *two* entries — the real
// client and the app's own anycast address — so X-Forwarded-For ends
// "..., <client>, <fly-app-ip>", and only a two-hop walk in from the right
// lands on the client. Whatever a client prepended stays out of reach.
// See resolveTrustProxy for the full set of accepted values.
const TRUST_PROXY = resolveTrustProxy(process.env.TRUST_PROXY);

// Belt and braces on top of the hop count: a header the platform overwrites on
// every request (Fly.io's is Fly-Client-IP) cannot be seeded by the client at
// all, so with it set the hop count stops being load-bearing. Only consulted
// when TRUST_PROXY is set — see resolveClientIp.
const CLIENT_IP_HEADER = resolveClientIpHeader(process.env.CLIENT_IP_HEADER);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', TRUST_PROXY);

// Cross-origin access for public/embed.html, hosted somewhere other than this
// server. DEFAULT CLOSED: with CORS_ALLOWED_ORIGINS unset this middleware is a
// no-op and the API stays same-origin exactly as before. It is mounted BEFORE
// express.json so a preflight is answered without parsing a body, and before
// every route so OPTIONS never reaches a rate limiter. See server/cors.js.
const corsMiddleware = corsFromEnv(process.env);
app.use(corsMiddleware);

app.use(express.json({ limit: JSON_BODY_LIMIT }));

// express.json() throws on malformed/oversized bodies; without this handler
// those surface as an opaque 500 or an HTML error page.
app.use((err, req, res, next) => {
  if (!err) return next();
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'body_too_large', message: `Request body exceeds ${JSON_BODY_LIMIT}.` });
  }
  if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'invalid_json', message: 'Request body must be valid JSON.' });
  }
  return next(err);
});

app.use(express.static(path.join(__dirname, '..', 'public')));

// KaTeX is served from the installed package rather than a CDN, on purpose:
// the browser then loads no third-party origin, the app keeps working on a
// locked-down network or with an outbound egress policy, and the CSS, JS and
// the ~60 font files can never drift apart from each other or disappear when
// someone else's CDN has a bad day. It costs a static mount and ~4MB in the
// image (katex is a prod dependency, so `npm ci --omit=dev` installs it).
// Resolved via require.resolve so a hoisted or nested node_modules both work.
try {
  const katexDist = path.join(path.dirname(require.resolve('katex/package.json')), 'dist');
  // Cached for a day but NOT `immutable`: these URLs carry no version or
  // hash, so bumping the katex dependency has to be able to invalidate them.
  app.use('/vendor/katex', express.static(katexDist, { maxAge: '1d' }));
} catch (err) {
  // Not fatal: the UI falls back to showing LaTeX as plain text.
  console.warn('[server] katex assets not found, math will render unstyled:', err?.message ?? err);
}

let agentModelsCache = null;

export async function loadAgentModels() {
  if (agentModelsCache) return agentModelsCache;
  const raw = await readFile(path.join(__dirname, 'config', 'agents.json'), 'utf8');
  const parsed = JSON.parse(raw);
  const models = (Array.isArray(parsed?.models) ? parsed.models : [])
    .filter((m) => typeof m === 'string' && m.trim())
    .slice(0, 28);
  agentModelsCache = models;
  return models;
}

function isConfigured() {
  return Boolean(process.env.FREELLMAPI_BASE_URL && process.env.FREELLMAPI_API_KEY);
}

// How long a real router probe is reused before we spend another one.
// The router is a SHARED resource — every app pointed at it draws on the same
// provider quota and rate-limit budget — and uptime monitors poll /api/health
// every 30s–5min, per monitor. Without this cache, monitoring alone would be a
// steady background load on the router. Tune here, not inline.
export const ROUTER_HEALTH_TTL_MS = Number(process.env.ROUTER_HEALTH_TTL_MS) || 45_000;

let routerHealthCache = null; // { key, checkedAt, reachable, error?, errorCode?, latencyMs? }
let routerProbeInFlight = null;

/** Test seam: drop the memoised probe result. */
export function resetRouterHealthCache() {
  routerHealthCache = null;
  routerProbeInFlight = null;
}

/**
 * Real router reachability, memoised for ROUTER_HEALTH_TTL_MS. Concurrent
 * callers share one in-flight probe, so a burst of health checks is still at
 * most one request to the router.
 */
async function checkRouterCached(now = Date.now()) {
  const baseUrl = process.env.FREELLMAPI_BASE_URL;
  const apiKey = process.env.FREELLMAPI_API_KEY;
  // Key on the target so a reconfigured router isn't judged by a stale probe.
  const key = `${baseUrl ?? ''}|${apiKey ? 'set' : 'unset'}`;

  if (!baseUrl || !apiKey) {
    return {
      reachable: false,
      checkedAt: now,
      error: 'FREELLMAPI_BASE_URL / FREELLMAPI_API_KEY are not set, so the router was not contacted.',
      errorCode: 'not_configured',
    };
  }

  if (routerHealthCache && routerHealthCache.key === key && now - routerHealthCache.checkedAt < ROUTER_HEALTH_TTL_MS) {
    return routerHealthCache;
  }
  if (routerProbeInFlight) return routerProbeInFlight;

  routerProbeInFlight = probeRouter({ baseUrl, apiKey })
    .then((result) => {
      routerHealthCache = { ...result, key, checkedAt: Date.now() };
      return routerHealthCache;
    })
    .finally(() => {
      routerProbeInFlight = null;
    });

  return routerProbeInFlight;
}

/** Wraps an async handler so a rejection becomes a clean 500, never a hang. */
function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

// Liveness only: "this process is up and serving HTTP". It deliberately
// checks nothing else, which is what makes it safe for a supervisor that
// RESTARTS the container on failure (the Docker HEALTHCHECK) — restarting
// cannot fix a down router or an empty agents.json, so those must not fail
// this endpoint. Use /api/health for readiness/config instead.
app.get('/api/live', (req, res) => {
  res.json({ ok: true, uptimeSeconds: Math.round(process.uptime()) });
});

// Readiness: config is present AND the router actually answered. Unlike
// /api/live this can fail for reasons a restart cannot fix, which is exactly
// why the Docker HEALTHCHECK points at /api/live instead — see the note there.
app.get(
  '/api/health',
  asyncRoute(async (req, res) => {
    const models = await loadAgentModels();
    const configured = isConfigured();
    const router = await checkRouterCached();
    const ok = configured && models.length > 0 && router.reachable === true;

    res.status(ok ? 200 : 503).json({
      ok,
      configured,
      agentCount: models.length,
      routerReachable: router.reachable,
      routerCheckedAt: new Date(router.checkedAt).toISOString(),
      ...(router.latencyMs === undefined ? {} : { routerLatencyMs: router.latencyMs }),
      ...(router.error ? { routerError: router.error, routerErrorCode: router.errorCode } : {}),
    });
  }),
);

app.get(
  '/api/config',
  asyncRoute(async (req, res) => {
    const models = await loadAgentModels();
    res.json({
      agentCount: models.length,
      configured: isConfigured(),
      maxMessageChars: MAX_MESSAGE_CHARS,
      maxImagePromptChars: MAX_IMAGE_PROMPT_CHARS,
      // Code mode: the allowlist the UI's language picker is built from.
      // The council WRITES code; it never runs it — see README "Code mode".
      modes: CHAT_MODES,
      codeLanguages: codeLanguageCatalog(),
      // Notes mode: the output-format allowlist the UI's picker is built from.
      // The council COMPOSES notes; it never compiles a PDF — see README
      // "Notes mode".
      notesFormats: notesFormatCatalog(),
      defaultNotesFormat: DEFAULT_NOTES_FORMAT,
      notesStyleUrl: UNINOTES_STYLE_URL,
      maxNotesSubjectChars: MAX_NOTES_SUBJECT_CHARS,
      // The browser downscales and rejects against these before uploading, so
      // the caps live in one place and the UI never has to guess them.
      vision: {
        maxImageEdge: MAX_IMAGE_EDGE,
        maxImageBytes: MAX_IMAGE_BYTES,
        maxTotalImageBytes: MAX_TOTAL_IMAGE_BYTES,
        maxImages: MAX_IMAGES_PER_MESSAGE,
        acceptedTypes: ALLOWED_IMAGE_MIME_TYPES,
      },
      maxUploadBytes: MAX_UPLOAD_BYTES,
      maxUploadFiles: MAX_UPLOAD_FILES,
      uploadTtlMs: UPLOAD_TTL_MS,
      allowedExtensions: ALLOWED_EXTENSIONS,
      // Lets the UI decide whether to render the web toggle at all, and to
      // say honestly which search provider is behind it.
      webEnabled: WEB_ACCESS_ENABLED,
      webSearchProvider: WEB_ACCESS_ENABLED ? resolveSearchProvider().provider : 'none',
      // Browser rendering is a TRANSPORT, not a feature surface: there is no
      // UI for it on purpose. Advertised so an API client can tell whether
      // `browser: true` will be honoured at all.
      webBrowserEnabled: WEB_ACCESS_ENABLED && BROWSER_ENABLED,
      webBrowserDefault: WEB_ACCESS_ENABLED && BROWSER_ENABLED && BROWSER_RENDER_BY_DEFAULT,
      // SEAM (feat/synth). Judge synthesis and fast mode, so the UI can offer
      // them honestly (and say what the server default is) rather than
      // hardcoding assumptions of its own.
      synthesis: {
        enabled: true,
        // Whether a request that says nothing about it gets synthesis.
        defaultOn: SYNTHESIS_ENABLED_BY_DEFAULT,
        judgeModel: JUDGE_MODEL,
        topN: SYNTHESIS_TOP_N,
        // Stated plainly: this is the concrete price of ticking the box.
        extraModelCallsPerQuestion: 1,
      },
      fastMode: { enabled: true, model: FAST_MODEL },
      // Conversation memory. `persistent` is the honest bit: in-memory mode
      // works identically until the process restarts, and the UI says so
      // rather than promising durability it does not have.
      memory: {
        enabled: true,
        storageMode: conversationStore.mode,
        persistent: conversationStore.mode === 'file',
        historyBudgetChars: HISTORY_BUDGET_CHARS,
        historyMessageChars: HISTORY_MESSAGE_CHARS,
        maxTurns: HISTORY_MAX_TURNS,
        exportFormats: EXPORT_FORMATS,
      },
      workspacesEnabled: true,
      // MERGE NOTE: feat/workspace called this `maxUploadBytes`, which is
      // already taken by feat/files' per-DOCUMENT cap above and means something
      // else entirely (a repo archive). Renamed so a UI reading either one
      // cannot get the wrong number.
      maxWorkspaceArchiveBytes: MAX_WORKSPACE_ARCHIVE_BYTES,
      maxSkillsPerChat: MAX_SKILLS_PER_CHAT,
      workspacesEphemeral: true,
      // AI-writing screening. Everything the UI needs to describe the feature
      // HONESTLY without hardcoding claims of its own — including the caveats
      // themselves, so the disclaimer in the browser and the one in the API
      // response can never drift apart.
      screening: {
        enabled: true,
        heuristic: true,
        naturalnessWeight: NATURALNESS_WEIGHT,
        minWordsForStatisticalStage: STAGE3_MIN_WORDS,
        maxScreenChars: MAX_SCREEN_CHARS,
        maxRewriteChars: MAX_REWRITE_CHARS,
        caveats: DETECTION_CAVEATS,
        // Stated in the payload so no client can present the number as a
        // prediction about somebody else's detector.
        predictsThirdPartyDetectors: false,
      },
    });
  }),
);

// `notes` and `rewrite` are full modes rather than flags because each changes
// what is being asked for (structure THIS source material as notes / rewrite
// THIS text) rather than how the answer is scored; `screen` stays a flag
// because it is orthogonal to every mode — a notes-mode or code-mode run can
// be screened too.
//
// SEAM (feat/synth): `fast` joins them for the same reason — it changes what
// is being asked for (one model's answer, not the council's) rather than how
// the answer is scored, and it is mutually exclusive with every other mode by
// construction.
export const CHAT_MODES = ['chat', 'code', 'notes', 'rewrite', 'fast'];

/** Cap on the free-text module/subject label notes mode puts in the header. */
export const MAX_NOTES_SUBJECT_CHARS = 120;

/** Maps an extraction error code onto the HTTP status it should surface as. */
function uploadErrorStatus(code) {
  if (code === 'file_too_large') return 413;
  if (code === 'extraction_failed') return 422;
  return 400;
}

// Accepts multipart/form-data with one or more parts named `files`.
//
// multipart rather than base64-in-JSON: base64 inflates every payload by a
// third, and the JSON body cap here is 64kb — raising it to ~14MB to fit a
// 10MB file would also raise it for /api/chat, handing every caller a much
// bigger buffer to abuse. multipart keeps the two limits independent and
// lets multer abort an oversized part mid-stream.
app.post('/api/upload', (req, res, next) => {
  const limit = uploadLimiter.hit(resolveClientIp(req, { trustProxy: TRUST_PROXY, clientIpHeader: CLIENT_IP_HEADER }));
  res.setHeader('X-RateLimit-Limit', String(UPLOAD_RATE_LIMIT_MAX));
  res.setHeader('X-RateLimit-Remaining', String(limit.remaining));
  if (!limit.allowed) {
    res.setHeader('Retry-After', String(limit.retryAfterSeconds));
    return res.status(429).json({
      error: 'rate_limited',
      message: `Too many uploads. Try again in ${limit.retryAfterSeconds}s.`,
    });
  }

  uploadMiddleware(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          error: 'file_too_large',
          message: `Each file must be ${MAX_UPLOAD_BYTES} bytes or fewer.`,
        });
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_PART_COUNT') {
        return res.status(413).json({
          error: 'too_many_files',
          message: `At most ${MAX_UPLOAD_FILES} files per upload.`,
        });
      }
      if (err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({
          error: 'unexpected_field',
          message: `Send files in a form field named "files" (got "${err.field}").`,
        });
      }
      return res.status(400).json({ error: 'invalid_upload', message: err.message });
    }
    if (err) return next(err);

    return asyncRoute(handleUpload)(req, res, next);
  });
});

async function handleUpload(req, res) {
  const files = Array.isArray(req.files) ? req.files : [];
  if (files.length === 0) {
    return res.status(400).json({
      error: 'no_files',
      message: 'Attach at least one file in a multipart form field named "files".',
    });
  }
  if (files.length > MAX_UPLOAD_FILES) {
    return res
      .status(413)
      .json({ error: 'too_many_files', message: `At most ${MAX_UPLOAD_FILES} files per upload.` });
  }

  // All-or-nothing, in two passes: extract everything first, and only touch
  // the store once every file has passed. Storing as we go would leave the
  // accepted half of a rejected batch sitting in memory under ids the client
  // never receives — invisible, unreferenced, and alive until its TTL.
  //
  // Extraction is sequential rather than parallel because a PDF parse is
  // CPU-bound and this single process also has council runs to serve.
  const extracted = [];
  for (const file of files) {
    const result = await extractText({ buffer: file.buffer, filename: file.originalname });
    if (result.error) {
      return res
        .status(uploadErrorStatus(result.error.code))
        .json({ error: result.error.code, message: result.error.message });
    }
    extracted.push(result);
  }

  const uploads = extracted.map((file) =>
    uploadStore.put({
      name: file.name,
      kind: file.kind,
      bytes: file.bytes,
      text: file.text,
      fence: file.fence,
    }),
  );

  return res.status(201).json({ uploads });
}

app.get('/api/uploads/:id', (req, res) => {
  const entry = uploadStore.get(req.params.id);
  if (!entry) {
    return res.status(404).json({
      error: 'unknown_upload',
      message: `No upload ${req.params.id} — it may have expired (uploads live ${Math.round(UPLOAD_TTL_MS / 60000)} minutes).`,
    });
  }
  res.json(uploadStore.describe(entry));
});

app.delete('/api/uploads/:id', (req, res) => {
  const removed = uploadStore.remove(req.params.id);
  if (!removed) {
    return res.status(404).json({ error: 'unknown_upload', message: `No upload ${req.params.id}.` });
  }
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Conversations (feat/memory)
//
// Unlike uploads and workspaces above, THIS is persistent: SQLite on a Fly
// volume when one is mounted. See docs/MEMORY.md. Every route degrades to one
// honest 503 when the store is unavailable rather than pretending to save.
// ---------------------------------------------------------------------------

app.get('/api/conversations', (req, res) => {
  if (limited(conversationLimiter, req, res, 'conversation requests')) return;
  res.json({
    // Always true: with Node >= 22 a booted app always has a store. Kept on
    // the wire because the client uses it to decide whether to offer the
    // sidebar at all, and a future deployment may switch it off.
    enabled: true,
    storage: { mode: conversationStore.mode, persistent: conversationStore.mode === 'file' },
    conversations: conversationStore.list(),
  });
});

app.post('/api/conversations', (req, res) => {
  if (limited(conversationLimiter, req, res, 'conversation requests')) return;
  const title = typeof req.body?.title === 'string' && req.body.title.trim() ? req.body.title.trim() : 'New chat';
  const { conversation } = conversationStore.create({ title });
  res.status(201).json({ ok: true, conversation });
});

app.get('/api/conversations/:id', (req, res) => {
  if (limited(conversationLimiter, req, res, 'conversation requests')) return;
  const conversation = conversationStore.get(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'unknown_conversation', message: 'No such conversation.' });
  res.json({ ok: true, conversation });
});

app.patch('/api/conversations/:id', (req, res) => {
  if (limited(conversationLimiter, req, res, 'conversation requests')) return;
  const title = req.body?.title;
  if (typeof title !== 'string' || !title.trim()) {
    return res.status(400).json({ error: 'invalid_title', message: 'title must be a non-empty string.' });
  }
  const result = conversationStore.rename(req.params.id, title);
  if (!result.ok) return res.status(404).json({ error: 'unknown_conversation', message: 'No such conversation.' });
  res.json({ ok: true, title: result.title });
});

app.delete('/api/conversations/:id', (req, res) => {
  if (limited(conversationLimiter, req, res, 'conversation requests')) return;
  const result = conversationStore.remove(req.params.id);
  if (!result.ok) return res.status(404).json({ error: 'unknown_conversation', message: 'No such conversation.' });
  res.status(204).end();
});

// Export. Server-side so a conversation can leave this app without the UI —
// the browser uses the same endpoint and downloads the response, rather than
// re-implementing the formatting and drifting from it.
app.get('/api/conversations/:id/export', (req, res) => {
  if (limited(conversationLimiter, req, res, 'conversation requests')) return;
  const format = String(req.query.format ?? 'md').toLowerCase();
  if (!EXPORT_FORMATS.includes(format)) {
    return res.status(400).json({
      error: 'unsupported_format',
      message: `format must be one of: ${EXPORT_FORMATS.join(', ')}.`,
      supportedFormats: EXPORT_FORMATS,
    });
  }
  const conversation = conversationStore.get(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'unknown_conversation', message: 'No such conversation.' });
  const body = exportConversation(conversation, format);
  res.setHeader('Content-Type', exportMimeType(format));
  res.setHeader('Content-Disposition', `attachment; filename="${exportFilename(conversation, format)}"`);
  res.send(body);
});

// Usage. Everything here is MEASURED from runs this app performed. It says
// nothing about the router's quotas, because this app cannot see them — the
// page states that rather than drawing a gauge out of nothing.
app.get('/api/usage', (req, res) => {
  if (limited(conversationLimiter, req, res, 'usage requests')) return;
  res.json({
    ...conversationStore.usage(),
    // Not decoration and not removable: the honest boundary of this page.
    quotaVisible: false,
    quotaNote:
      'This app cannot see your FreeLLMAPI router’s provider quotas, so none are shown. ' +
      'Everything below is counted from council runs this server performed.',
  });
});

/**
 * Validates an /api/chat body. Returns `{ message, ...optional }`, or
 * `{ error: { status, body } }` describing the 4xx to send — kept pure so it
 * is unit-testable without a live server.
 *
 * OPTIONAL-FIELD CONVENTION: **absent key**. A plain `{ message: 'hi' }`
 * request validates to exactly `{ message: 'hi' }` — no `images: []`, no
 * `uploadIds: []`, no `web: false`. A key appears only when the caller
 * actually supplied it (or when a mode genuinely activates it: `mode: 'code'`
 * brings `language` with it). Every feature branch that added an optional
 * field follows this, which is why the original exact-shape `toEqual`
 * assertions in tests/validateChatRequest.test.js still pass untouched. If you
 * add a field here, keep it absent by default.
 *
 * `uploadIds`: only the *shape* is checked here; whether each id still
 * resolves is a question for the store, which this function deliberately
 * does not reach into so it stays pure.
 */
export function validateChatRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: { status: 400, body: { error: 'invalid_body', message: 'Request body must be a JSON object.' } } };
  }
  const { message } = body;
  if (typeof message !== 'string') {
    return {
      error: {
        status: 400,
        body: { error: 'invalid_message', message: 'message is required and must be a string.' },
      },
    };
  }

  const validatedImages = validateImages(body.images);
  if (validatedImages.error) return validatedImages;
  const { images } = validatedImages;

  const trimmed = message.trim();
  // An image on its own is a legitimate question ("what is this?"), so an empty
  // text field is only an error when nothing else was attached.
  if (!trimmed && images.length === 0) {
    return { error: { status: 400, body: { error: 'empty_message', message: 'message must not be empty.' } } };
  }
  if (trimmed.length > MAX_MESSAGE_CHARS) {
    return {
      error: {
        status: 413,
        body: {
          error: 'message_too_long',
          message: `message must be ${MAX_MESSAGE_CHARS} characters or fewer (got ${trimmed.length}).`,
        },
      },
    };
  }

  // --- code mode -----------------------------------------------------------
  const { mode: rawMode, language: rawLanguage } = body;
  let mode = 'chat';
  if (rawMode !== undefined && rawMode !== null) {
    if (typeof rawMode !== 'string' || !CHAT_MODES.includes(rawMode)) {
      return {
        error: {
          status: 400,
          body: {
            error: 'invalid_mode',
            message: `mode must be one of: ${CHAT_MODES.join(', ')}.`,
            supportedModes: CHAT_MODES,
          },
        },
      };
    }
    mode = rawMode;
  }

  let language = null;
  if (rawLanguage !== undefined && rawLanguage !== null && rawLanguage !== '') {
    if (mode !== 'code') {
      return {
        error: {
          status: 400,
          body: {
            error: 'language_requires_code_mode',
            message: 'language is only meaningful with mode: "code". Set mode to "code" or drop language.',
          },
        },
      };
    }
    // Unknown languages are rejected rather than quietly dropped: silently
    // ignoring the hint would produce code in some other language with no
    // explanation of why.
    const canonical = typeof rawLanguage === 'string' ? normalizeLanguage(rawLanguage) : null;
    if (!canonical) {
      return {
        error: {
          status: 400,
          body: {
            error: 'unsupported_language',
            message: `language must be one of the supported ids (got ${JSON.stringify(rawLanguage)}).`,
            supportedLanguages: CODE_LANGUAGE_IDS,
          },
        },
      };
    }
    language = canonical;
  }

  // --- notes mode ----------------------------------------------------------
  // Same shape as code mode: `mode: 'notes'` activates `notesFormat` (which
  // defaults rather than being absent, exactly as `language` does), and an
  // unknown format is a 4xx rather than a silent fallback. `notesSubject` is
  // genuinely optional and stays absent unless supplied.
  const { notesFormat: rawNotesFormat, notesSubject: rawNotesSubject } = body;
  let notesFormat = DEFAULT_NOTES_FORMAT;
  if (rawNotesFormat !== undefined && rawNotesFormat !== null && rawNotesFormat !== '') {
    if (mode !== 'notes') {
      return {
        error: {
          status: 400,
          body: {
            error: 'notes_format_requires_notes_mode',
            message: 'notesFormat is only meaningful with mode: "notes". Set mode to "notes" or drop notesFormat.',
          },
        },
      };
    }
    const canonicalFormat = typeof rawNotesFormat === 'string' ? normalizeNotesFormat(rawNotesFormat) : null;
    if (!canonicalFormat) {
      return {
        error: {
          status: 400,
          body: {
            error: 'unsupported_notes_format',
            message: `notesFormat must be one of the supported ids (got ${JSON.stringify(rawNotesFormat)}).`,
            supportedNotesFormats: NOTES_FORMAT_IDS,
          },
        },
      };
    }
    notesFormat = canonicalFormat;
  }

  let notesSubject;
  if (rawNotesSubject !== undefined && rawNotesSubject !== null && rawNotesSubject !== '') {
    if (mode !== 'notes') {
      return {
        error: {
          status: 400,
          body: {
            error: 'notes_subject_requires_notes_mode',
            message: 'notesSubject is only meaningful with mode: "notes". Set mode to "notes" or drop notesSubject.',
          },
        },
      };
    }
    if (typeof rawNotesSubject !== 'string' || !rawNotesSubject.trim()) {
      return {
        error: {
          status: 400,
          body: { error: 'invalid_notes_subject', message: 'notesSubject must be a non-empty string when present.' },
        },
      };
    }
    if (rawNotesSubject.trim().length > MAX_NOTES_SUBJECT_CHARS) {
      return {
        error: {
          status: 400,
          body: {
            error: 'invalid_notes_subject',
            message: `notesSubject must be ${MAX_NOTES_SUBJECT_CHARS} characters or fewer.`,
          },
        },
      };
    }
    notesSubject = rawNotesSubject.trim();
  }

  // --- AI-writing screening ------------------------------------------------
  // Absent-key like everything else: `{ message }` stays exactly `{ message }`.
  // `mode: 'rewrite'` ACTIVATES screening the way `mode: 'code'` activates
  // `language` — a rewrite that did not report its before/after score would be
  // a black box, so the mode brings the flag with it and an explicit
  // `screen: false` alongside it is overridden rather than honoured.
  const { screen } = body;
  if (screen !== undefined && typeof screen !== 'boolean') {
    return {
      error: { status: 400, body: { error: 'invalid_screen', message: 'screen must be a boolean when present.' } },
    };
  }
  const screening = mode === 'rewrite' ? true : screen;

  // --- judge synthesis & fast mode (feat/synth) ----------------------------
  // SEAM (feat/synth). Absent-key like everything else: `{ message }` stays
  // exactly `{ message }`, so `synthesize` appears only when the caller
  // actually supplied it. When it is absent the server applies its own
  // SYNTHESIS_ENABLED default at request time — that decision belongs to the
  // route, not to this pure validator, which must not read env to stay
  // testable.
  //
  // The combination rules below are ENFORCED with a 400 rather than being
  // silently ignored, because both flags cost real quota and a caller that
  // asked for something incoherent deserves to be told.
  const { synthesize } = body;
  if (synthesize !== undefined && typeof synthesize !== 'boolean') {
    return {
      error: {
        status: 400,
        body: { error: 'invalid_synthesize', message: 'synthesize must be a boolean when present.' },
      },
    };
  }

  if (mode === 'fast') {
    // Fast mode is ONE call: no fan-out, so nothing to synthesise from.
    if (synthesize === true) {
      return {
        error: {
          status: 400,
          body: {
            error: 'synthesis_requires_council',
            message:
              'synthesize: true needs a council to combine answers from, and mode: "fast" runs a single model. ' +
              'Drop one of the two.',
          },
        },
      };
    }
    // Screening's payload is a per-agent panel column over the scoring
    // matrix; fast mode never scores, so there is no panel to report.
    if (screen === true) {
      return {
        error: {
          status: 400,
          body: {
            error: 'screen_requires_council',
            message:
              'screen: true reports a per-agent panel from the scoring matrix, and mode: "fast" does not score. ' +
              'Use mode "chat" to screen an answer.',
          },
        },
      };
    }
  }

  // --- attachments ---------------------------------------------------------
  // MERGE NOTE: adapted from feat/files, which returned `uploadIds: []` on
  // every request. Under the absent-key convention documented above the key
  // only appears when ids were actually supplied — callers downstream use
  // `validated.uploadIds ?? []`.
  const rawIds = body.uploadIds;
  const invalidIds = {
    error: {
      status: 400,
      body: { error: 'invalid_upload_ids', message: 'uploadIds must be an array of upload id strings.' },
    },
  };
  if (rawIds !== undefined && rawIds !== null && !Array.isArray(rawIds)) return invalidIds;
  const uploadIds = (rawIds ?? []).map((id) => (typeof id === 'string' ? id.trim() : id)).filter((id) => id !== '');
  if (uploadIds.some((id) => typeof id !== 'string')) return invalidIds;
  if (uploadIds.length > MAX_UPLOAD_FILES) {
    return {
      error: {
        status: 413,
        body: {
          error: 'too_many_uploads',
          message: `At most ${MAX_UPLOAD_FILES} files can be attached to one question (got ${uploadIds.length}).`,
        },
      },
    };
  }
  if (new Set(uploadIds).size !== uploadIds.length) {
    return {
      error: {
        status: 400,
        body: { error: 'duplicate_upload_ids', message: 'The same file was attached more than once.' },
      },
    };
  }

  // --- web access ----------------------------------------------------------
  // MERGE NOTE: adapted from feat/web, which returned `web: false` on every
  // request. Under the absent-key convention the key appears only when the
  // caller supplied it; downstream reads `validated.web === true`. An explicit
  // `web: false` is still echoed back, because the caller did supply it.
  const { web } = body;
  if (web !== undefined && typeof web !== 'boolean') {
    return {
      error: { status: 400, body: { error: 'invalid_web', message: 'web must be a boolean when present.' } },
    };
  }

  // Browser rendering: a TRANSPORT choice for the same web retrieval, not a
  // separate capability. Absent-key convention as everywhere else, and the
  // server still decides whether to honour it (WEB_BROWSER_ENABLED).
  const { browser } = body;
  if (browser !== undefined && typeof browser !== 'boolean') {
    return {
      error: { status: 400, body: { error: 'invalid_browser', message: 'browser must be a boolean when present.' } },
    };
  }

  // --- workspace & skills --------------------------------------------------
  // Already absent-key on its own branch; unchanged here.
  const { workspaceId, skillIds } = body;
  if (workspaceId !== undefined) {
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
      return {
        error: { status: 400, body: { error: 'invalid_workspace_id', message: 'workspaceId must be a non-empty string.' } },
      };
    }
    if (workspaceId.length > 128) {
      return { error: { status: 400, body: { error: 'invalid_workspace_id', message: 'workspaceId is too long.' } } };
    }
  }

  let normalisedSkillIds;
  if (skillIds !== undefined) {
    if (!Array.isArray(skillIds)) {
      return { error: { status: 400, body: { error: 'invalid_skill_ids', message: 'skillIds must be an array of strings.' } } };
    }
    if (skillIds.length > MAX_SKILLS_PER_CHAT) {
      return {
        error: {
          status: 400,
          body: {
            error: 'too_many_skills',
            message: `At most ${MAX_SKILLS_PER_CHAT} skills can be applied to one question.`,
          },
        },
      };
    }
    if (!skillIds.every((sk) => typeof sk === 'string' && sk.trim() && sk.length <= 128)) {
      return { error: { status: 400, body: { error: 'invalid_skill_ids', message: 'Every skillId must be a non-empty string.' } } };
    }
    normalisedSkillIds = [...new Set(skillIds)];
  }

  // --- conversation memory -------------------------------------------------
  // Absent-key, and load-bearing: a request WITHOUT `conversationId` must be
  // byte-identical to one made before this feature existed — no history is
  // read, nothing is written, no conversation is created. That is what keeps
  // the standalone client, the API and every existing test unchanged.
  const { conversationId } = body;
  if (conversationId !== undefined && conversationId !== null) {
    if (typeof conversationId !== 'string' || !conversationId.trim() || conversationId.length > 128) {
      return {
        error: {
          status: 400,
          body: {
            error: 'invalid_conversation_id',
            message: 'conversationId must be a non-empty string of at most 128 characters.',
          },
        },
      };
    }
  }

  // --- assemble (absent-key: only supplied/activated fields appear) --------
  return {
    // An image with no text is a legitimate question; substitute a prompt so
    // the user turn is never empty.
    message: trimmed || (images.length > 0 ? DEFAULT_IMAGE_PROMPT : trimmed),
    ...(mode === 'code' ? { mode, language } : {}),
    ...(mode === 'notes' ? { mode, notesFormat, ...(notesSubject === undefined ? {} : { notesSubject }) } : {}),
    ...(mode === 'rewrite' ? { mode } : {}),
    // SEAM (feat/synth): fast mode carries no options of its own.
    ...(mode === 'fast' ? { mode } : {}),
    ...(screening === undefined ? {} : { screen: screening }),
    ...(synthesize === undefined ? {} : { synthesize }),
    ...(images.length > 0 ? { images } : {}),
    ...(uploadIds.length > 0 ? { uploadIds } : {}),
    ...(web === undefined ? {} : { web }),
    ...(browser === undefined ? {} : { browser }),
    ...(workspaceId === undefined ? {} : { workspaceId: workspaceId.trim() }),
    ...(normalisedSkillIds === undefined ? {} : { skillIds: normalisedSkillIds }),
    ...(conversationId === undefined || conversationId === null
      ? {}
      : { conversationId: conversationId.trim() }),
  };
}

// ---------------------------------------------------------------------------
// Workspaces & skills
//
// EVERYTHING HERE IS EPHEMERAL AND IN-MEMORY. A restart, a redeploy, or a Fly
// machine move loses every workspace and every skill. That is a deliberate v1
// choice, not an oversight — persisting them means persisting arbitrary cloned
// third-party code, which is a much larger surface than this app wants.
// ---------------------------------------------------------------------------

function limited(limiter, req, res, what) {
  const limit = limiter.hit(resolveClientIp(req, { trustProxy: TRUST_PROXY, clientIpHeader: CLIENT_IP_HEADER }));
  res.setHeader('X-RateLimit-Limit', String(limiter.max));
  res.setHeader('X-RateLimit-Remaining', String(limit.remaining));
  if (limit.allowed) return null;
  res.setHeader('Retry-After', String(limit.retryAfterSeconds));
  res.status(429).json({ error: 'rate_limited', message: `Too many ${what}. Try again in ${limit.retryAfterSeconds}s.` });
  return limit;
}

function requireRouterConfig(res) {
  const baseUrl = process.env.FREELLMAPI_BASE_URL;
  const apiKey = process.env.FREELLMAPI_API_KEY;
  if (!baseUrl || !apiKey) {
    res.status(503).json({
      error: 'not_configured',
      message: 'Set FREELLMAPI_BASE_URL and FREELLMAPI_API_KEY in .env — see README setup.',
    });
    return null;
  }
  return { baseUrl, apiKey };
}

function workspaceSummary(id, ws) {
  return {
    id,
    name: ws.name,
    source: ws.source,
    fileCount: ws.index.manifest.length,
    languages: [...new Set(ws.index.manifest.map((f) => f.language))].sort(),
    indexedBytes: ws.index.manifest.reduce((s, f) => s + f.bytes, 0),
    chunkCount: ws.index.chunks.length,
    skipped: ws.stats?.skipped,
    truncatedIndex: ws.stats?.budgetExhausted === true,
  };
}

// A raw-body parser scoped to this one route. It only engages for non-JSON
// content types, so a `{ gitUrl }` body still goes through the global
// express.json() above and an archive upload arrives as a Buffer.
const archiveBody = express.raw({
  type: (req) => !/^application\/json\b/i.test(req.headers['content-type'] ?? ''),
  // MERGE NOTE: the WORKSPACE archive cap, not feat/files' per-document one —
  // they were both called MAX_UPLOAD_BYTES before the merge.
  limit: MAX_WORKSPACE_ARCHIVE_BYTES,
});

app.post(
  '/api/workspace',
  archiveBody,
  asyncRoute(async (req, res) => {
    const isArchive = Buffer.isBuffer(req.body);

    // Shape and URL validation runs BEFORE the rate limiter on purpose. These
    // checks are free — no process spawned, no bytes unpacked — and charging a
    // rejected request against the ingest budget would lock a user out for a
    // minute for mistyping a URL twice. The limiter guards the expensive work
    // (clone / extract / index), which is what actually needs guarding.
    let validatedUrl = null;
    if (!isArchive) {
      const body = req.body ?? {};
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({ error: 'invalid_body', message: 'Request body must be a JSON object.' });
      }
      if (typeof body.gitUrl !== 'string') {
        return res.status(400).json({
          error: 'invalid_request',
          message: 'Send { "gitUrl": "https://…" } as JSON, or a zip/tar.gz body with a non-JSON Content-Type.',
        });
      }
      const check = validateGitUrl(body.gitUrl);
      if (!check.ok) return res.status(400).json({ error: check.reason, message: check.message });
      validatedUrl = check.url;
    } else if (sniffArchiveKind(req.body) === 'unknown') {
      return res.status(400).json({
        error: 'unsupported_archive',
        message: 'Upload is not a zip, tar, or tar.gz archive.',
      });
    }

    if (limited(ingestLimiter, req, res, 'workspace imports')) return;

    try {
      let ingested;
      if (isArchive) {
        const name = String(req.query.name ?? 'upload').slice(0, 80).replace(/[^\w.\- ]/g, '') || 'upload';
        ingested = await ingestFromArchive(req.body, { name });
      } else {
        // Re-validated inside ingestFromGitUrl too: the validator is the single
        // gate in front of git, and it should not depend on a caller remembering
        // to run it first.
        ingested = await ingestFromGitUrl(validatedUrl);
      }

      if (ingested.index.manifest.length === 0) {
        return res.status(422).json({
          error: 'nothing_indexed',
          message: 'Nothing indexable was found — every file was excluded as binary, ignored, or over the size cap.',
        });
      }

      const value = {
        kind: 'workspace',
        name: ingested.name,
        source: ingested.source,
        index: ingested.index,
        stats: ingested.stats,
        summary: `${ingested.name} — ${ingested.index.manifest.length} files`,
      };
      const id = registry.set('workspace', value, { bytes: ingested.bytes });
      return res.status(201).json({ workspace: workspaceSummary(id, value), registry: registry.stats() });
    } catch (err) {
      if (err?.status && err?.code) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      throw err;
    }
  }),
);

app.get('/api/workspaces', (req, res) => {
  const items = registry
    .list('workspace')
    .map((meta) => {
      const ws = registry.get(meta.id);
      return ws ? { ...workspaceSummary(meta.id, ws), createdAt: meta.createdAt, expiresAt: meta.expiresAt } : null;
    })
    .filter(Boolean);
  res.json({ workspaces: items, registry: registry.stats(), ephemeral: true });
});

app.get('/api/workspace/:id', (req, res) => {
  const ws = registry.get(req.params.id);
  if (!ws || ws.kind !== 'workspace') {
    return res.status(404).json({ error: 'workspace_not_found', message: 'No such workspace — it may have expired.' });
  }
  // The manifest is metadata only; file contents are never served back out.
  res.json({ workspace: workspaceSummary(req.params.id, ws), manifest: ws.index.manifest });
});

app.delete('/api/workspace/:id', (req, res) => {
  const removed = registry.delete(req.params.id);
  res.status(removed ? 200 : 404).json({ ok: removed });
});

app.post(
  '/api/skill',
  asyncRoute(async (req, res) => {
    const body = req.body ?? null;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'invalid_body', message: 'Request body must be a JSON object.' });
    }
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const description = typeof body.description === 'string' ? body.description.trim() : '';
    if (!name || name.length > SKILL_LIMITS.maxNameChars) {
      return res.status(400).json({ error: 'invalid_name', message: `name is required and must be ${SKILL_LIMITS.maxNameChars} characters or fewer.` });
    }
    if (!description || description.length > SKILL_LIMITS.maxDescriptionChars) {
      return res.status(400).json({
        error: 'invalid_description',
        message: `description is required and must be ${SKILL_LIMITS.maxDescriptionChars} characters or fewer.`,
      });
    }

    let workspace;
    if (body.workspaceId !== undefined) {
      workspace = registry.get(String(body.workspaceId));
      if (!workspace || workspace.kind !== 'workspace') {
        return res.status(404).json({ error: 'workspace_not_found', message: 'No such workspace — it may have expired.' });
      }
    }
    const rawText = typeof body.text === 'string' ? body.text : '';
    if (!workspace && !rawText.trim()) {
      return res.status(400).json({ error: 'no_source', message: 'Provide either a workspaceId or a text body to distil from.' });
    }

    if (limited(skillLimiter, req, res, 'skill distillations')) return;
    const config = requireRouterConfig(res);
    if (!config) return;
    const models = await loadAgentModels();
    if (models.length === 0) {
      return res.status(503).json({ error: 'no_agents_configured', message: 'server/config/agents.json has no models listed.' });
    }

    try {
      const skill = await distillSkill({
        name,
        description,
        workspace,
        rawText,
        config: { ...config, models },
        runCouncilFn: runCouncil,
      });
      const value = { kind: 'skill', ...skill };
      const id = registry.set('skill', value, { bytes: estimateSkillBytes(value) });
      return res.status(201).json({ skill: { id, ...skill } });
    } catch (err) {
      if (err?.status) return res.status(err.status).json({ error: err.code ?? 'skill_failed', message: err.message });
      throw err;
    }
  }),
);

app.get('/api/skills', (req, res) => {
  const items = registry
    .list('skill')
    .map((meta) => {
      const skill = registry.get(meta.id);
      return skill
        ? {
            id: meta.id,
            name: skill.name,
            description: skill.description,
            sourceFiles: skill.sourceFiles,
            createdAt: meta.createdAt,
            expiresAt: meta.expiresAt,
          }
        : null;
    })
    .filter(Boolean);
  // Named in the payload so nobody reading this API ever concludes a model was
  // trained. A skill is a saved prompt, full stop.
  res.json({ skills: items, kind: 'prompt-pack', trainsModels: false, ephemeral: true });
});

app.delete('/api/skill/:id', (req, res) => {
  const removed = registry.delete(req.params.id);
  res.status(removed ? 200 : 404).json({ ok: removed });
});

/**
 * The source material a notes run was written FROM, as one string: the
 * attached documents, workspace/skill context and fetched pages, but NOT
 * notes mode's own directive (scoring an answer against the instructions that
 * produced it would reward parroting them). Used only to close over the
 * `coverage` and `faithfulness` criteria; returns null when nothing was
 * supplied, and those criteria say so in their descriptions.
 */
function sourceMaterialFor(attachments, augmentation, webContext) {
  const parts = [
    attachments?.context,
    augmentation?.extraContext,
    webContext?.ok ? webContext.extraContext : null,
  ].filter(Boolean);
  return parts.length ? parts.join('\n\n') : null;
}

app.post(
  '/api/chat',
  asyncRoute(async (req, res) => {
    const validated = validateChatRequest(req.body ?? null);
    if (validated.error) {
      return res.status(validated.error.status).json(validated.error.body);
    }

    const limit = chatLimiter.hit(resolveClientIp(req, { trustProxy: TRUST_PROXY, clientIpHeader: CLIENT_IP_HEADER }));
    res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT_MAX));
    res.setHeader('X-RateLimit-Remaining', String(limit.remaining));
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      return res.status(429).json({
        error: 'rate_limited',
        message: `Too many council runs. Try again in ${limit.retryAfterSeconds}s.`,
      });
    }

    const baseUrl = process.env.FREELLMAPI_BASE_URL;
    const apiKey = process.env.FREELLMAPI_API_KEY;
    if (!baseUrl || !apiKey) {
      return res.status(503).json({
        error: 'not_configured',
        message: 'Set FREELLMAPI_BASE_URL and FREELLMAPI_API_KEY in .env — see README setup.',
      });
    }

    const models = await loadAgentModels();
    if (models.length === 0) {
      return res
        .status(503)
        .json({ error: 'no_agents_configured', message: 'server/config/agents.json has no models listed.' });
    }

    // Vision gate. Sending an image to a text-only model is not a soft failure:
    // depending on the provider it either 400s or the image is silently dropped
    // and the model confidently answers about nothing. So when a message
    // carries images the panel is narrowed to members that can actually see,
    // and if that leaves nobody the request fails HERE — as a plain JSON 4xx,
    // before the SSE stream opens, so the browser gets a real error rather than
    // a stream that dribbles out 28 failures.
    const images = validated.images ?? [];
    let panel = models;
    let visionNote = null;
    if (images.length > 0) {
      const capability = await resolveVisionModels({ baseUrl, apiKey, models, listModels });
      panel = capability.models;
      if (panel.length === 0) {
        return res.status(422).json({
          error: 'no_vision_models',
          message:
            'None of the configured council models can accept images. ' +
            'Free-tier vision coverage is thin — add a vision-capable provider to your FreeLLMAPI router ' +
            '(Gemini, Llama 4 Scout/Maverick, a *-VL model), re-run `npm run generate-agents`, ' +
            'or list the ids explicitly in the VISION_MODELS env var.' +
            (capability.catalogError ? ` (The router's model catalog could not be read: ${capability.catalogError})` : ''),
          agentCount: models.length,
          ...(capability.catalogError ? { catalogError: capability.catalogError } : {}),
        });
      }
      visionNote = {
        imageCount: images.length,
        visionAgentCount: panel.length,
        totalAgentCount: models.length,
        basis: capability.basis,
        ...(capability.catalogError ? { catalogError: capability.catalogError } : {}),
      };
    }

    // Resolve attachments before the stream opens: an expired id must be a
    // clean 400 the UI can act on, not an `error` event mid-stream after the
    // user has already watched a spinner.
    const attachedFiles = [];
    for (const id of validated.uploadIds ?? []) {
      const entry = uploadStore.get(id);
      if (!entry) {
        return res.status(400).json({
          error: 'unknown_upload',
          message: `Attachment ${id} is no longer available — uploads expire after ${Math.round(UPLOAD_TTL_MS / 60000)} minutes. Re-attach the file and ask again.`,
        });
      }
      attachedFiles.push(entry);
    }

    // Rewrite mode resolves its source text BEFORE the stream opens, so
    // "there is nothing here to rewrite" is a clean 400 rather than a stream
    // that runs 28 models over an empty string.
    const isRewrite = validated.mode === 'rewrite';
    const rewriteSource = isRewrite
      ? resolveRewriteSource({ message: validated.message, attachedFiles })
      : null;
    if (isRewrite && !rewriteSource.text.trim()) {
      return res.status(400).json({
        error: 'nothing_to_rewrite',
        message: 'Rewrite mode needs some prose: type it, or attach a file whose text can be extracted.',
      });
    }

    // Two ways into web retrieval: the explicit `web: true` flag, or a bare
    // http(s) URL typed into the message. A pasted URL alone reads those pages
    // only and never spends a search — the user already said what to read.
    // Decided here, before the budget split, because which sources are active
    // determines each one's share.
    const typedUrls = extractUrls(validated.message);
    const wantsWeb = WEB_ACCESS_ENABLED && (validated.web === true || typedUrls.length > 0);

    // Decide each context source's share of the SHARED budget before any of
    // them builds anything, so a source truncates its own text with its own
    // marker rather than being cut blind by assembleCouncilContext later. Each
    // source's own cap still applies as a ceiling — this can only shrink it.
    // In rewrite mode the attached text IS the thing being rewritten and
    // travels in the user turn, so it must not ALSO be spent out of the shared
    // context budget as background material — that would send every model the
    // same document twice.
    const contextShares = allocateContextBudget([
      !isRewrite && attachedFiles.length > 0 && 'attachments',
      wantsWeb && 'web',
      (validated.workspaceId || validated.skillIds?.length) && 'workspace',
    ]);
    // SEAM (feat/memory): the conversation is resolved BEFORE the stream opens,
    // so an unknown id is a clean 400 rather than a mid-stream surprise. An
    // absent id skips all of this and leaves `history` empty.
    const conversationId = validated.conversationId ?? null;
    let historyMessages = [];
    let turnIndex = 0;
    if (conversationId) {
      const existing = conversationStore.get(conversationId, { includeRuns: false });
      if (!existing) {
        return res.status(404).json({
          error: 'unknown_conversation',
          message: `No conversation ${conversationId}. Create one with POST /api/conversations, or send without a conversationId.`,
        });
      }
      historyMessages = conversationStore.history(conversationId, { maxTurns: HISTORY_MAX_TURNS });
      turnIndex = conversationStore.nextTurn(conversationId);
    }
    // The canonical shared transcript every agent will see. Its budget is
    // RESERVED (see server/history.js), so it does not enter the split above.
    const history = buildHistoryContribution(historyMessages);

    const attachments = buildAttachmentContext(isRewrite ? [] : attachedFiles, {
      budgetChars: Math.min(MAX_ATTACHMENT_PROMPT_CHARS, contextShares.attachments ?? MAX_ATTACHMENT_PROMPT_CHARS),
    });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // A missing/expired workspace or skill is resolved BEFORE the SSE headers
    // would ideally go out, but the stream is already open by here, so it is
    // reported as an SSE error event rather than an HTTP status. The UI shows
    // it in the splash line either way.
    let clientGone = false;
    req.on('close', () => {
      clientGone = true;
    });

    const send = (event) => {
      if (clientGone || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    // ── SSE EVENT TAXONOMY ───────────────────────────────────────────────
    // Two patterns live here on purpose, and both are correct. Do not "unify"
    // them.
    //
    //   1. PRE-`status` PROGRESS/PROVENANCE events — `attachments` (here),
    //      `vision`, `sources`, `workspace`. They say what went INTO the
    //      prompt, and they must reach the user WHILE the council is still
    //      running: "your 80-page PDF was truncated" is only actionable if it
    //      arrives before the answer, not after.
    //
    //   2. STRUCTURED OUTPUT attached to the existing `result` event — code
    //      mode's parsed `result.code` blocks. That is derived FROM the
    //      winning answer, so it cannot exist until the answer does, and it
    //      belongs to the result rather than being a separate arrival.
    //
    // The test: does it describe the input (own event, emitted early) or the
    // output (payload on `result`)? See README "SSE events".
    if (attachments.files.length > 0) {
      send({
        type: 'attachments',
        files: attachments.files,
        totalChars: attachments.totalChars,
        includedChars: attachments.includedChars,
        budgetChars: attachments.budgetChars,
        truncated: attachments.truncated,
      });
    }

    try {
      // Tell the UI up front that the panel shrank and on what evidence, so a
      // 2-of-28 run never looks like 26 silent failures.
      if (visionNote) send({ type: 'vision', ...visionNote });

      const isCode = validated.mode === 'code';
      const isNotes = validated.mode === 'notes';
      // SEAM (feat/synth). `synthesize` absent => the operator's global
      // default (SYNTHESIS_ENABLED); explicitly supplied => the caller wins,
      // in both directions. Off by default because it costs +1 model call per
      // question on a shared free-tier quota. Fast mode never synthesises —
      // validateChatRequest already 400s the explicit combination, so this is
      // just belt and braces for the env-default path.
      const wantsSynthesis =
        validated.mode !== 'fast' && (validated.synthesize ?? SYNTHESIS_ENABLED_BY_DEFAULT) === true;
      // Screening is orthogonal to mode, and rewrite mode forces it on (see
      // validateChatRequest).
      const wantsScreen = validated.screen === true;

      // Pre-`status` provenance event — see the SSE EVENT TAXONOMY note above.
      // It describes the INPUT ("this is the text I am about to rewrite, from
      // here, this long, cut at N characters"), so it goes out early on its own
      // event; the before/after SCORES are output and ride on `result`.
      if (isRewrite) {
        send({
          type: 'rewrite-source',
          origin: rewriteSource.origin,
          chars: rewriteSource.chars,
          includedChars: rewriteSource.text.length,
          truncated: rewriteSource.truncated,
          maxChars: MAX_REWRITE_CHARS,
          ...(rewriteSource.names.length ? { files: rewriteSource.names } : {}),
          // Below this the detector's statistical stage declines to produce an
          // estimate, so the before/after numbers would be mostly noise. Said
          // up front rather than presented afterwards as if it were solid.
          shortSample: rewriteSource.text.split(/\s+/).filter(Boolean).length < MEANINGFUL_SOURCE_WORDS,
        });
      }

      // ---- Pre-council retrieval -------------------------------------
      // Runs ONCE, before the fan-out, and its output rides along as
      // extraContext on that single round. Anything fetched here is paid
      // for by every agent, so it is budgeted hard — both in webRetrieval.js
      // and by the share allocated above.
      let webContext = null;
      if (validated.web === true && !WEB_ACCESS_ENABLED) {
        send({ type: 'status', message: 'Web access is disabled on this server — answering without it.' });
      } else if (wantsWeb) {
        webContext = await gatherWebContext({
          message: validated.message,
          // Flag off + URL present => the user pasted a link, not a request
          // to go searching.
          explicitUrlsOnly: validated.web !== true && typedUrls.length > 0,
          // Same retrieval, different transport. Only reachable when the
          // deployment turned Chromium on; when it is on but the browser is
          // missing at runtime, gatherWebContext keeps the fetch result and
          // notes why rather than failing the round.
          renderJs:
            BROWSER_ENABLED && (validated.browser === true || (BROWSER_RENDER_BY_DEFAULT && validated.browser !== false)),
          ...(contextShares.web ? { contextMaxChars: contextShares.web } : {}),
          onStatus: (message) => send({ type: 'status', message }),
        });
        // Pre-status provenance event — see the SSE EVENT TAXONOMY note above.
        send({
          type: 'sources',
          ok: webContext.ok,
          searchStatus: webContext.searchStatus,
          sources: webContext.sources,
          ...(webContext.failedSources?.length ? { failedSources: webContext.failedSources } : {}),
          ...(webContext.truncated ? { truncated: true } : {}),
        });
      }

      // Workspace + skills: the same shape of contribution as the rest.
      // buildChatAugmentation throws a {status, code} error for an expired
      // workspace/skill; the catch below turns that into an SSE error event.
      let augmentation = { systemPrompt: undefined, extraContext: undefined, meta: null };
      if (validated.workspaceId || validated.skillIds?.length) {
        augmentation = buildChatAugmentation({
          registry,
          workspaceId: validated.workspaceId,
          skillIds: validated.skillIds ?? [],
          question: validated.message,
          onEvent: send,
          ...(contextShares.workspace ? { options: { contextChars: contextShares.workspace } } : {}),
        });
        // Pre-status provenance event — see the SSE EVENT TAXONOMY note above.
        // It carries which files were read and whether the budget truncated, so
        // the UI can show provenance while the answer is still being scored.
        if (augmentation.meta?.workspace || augmentation.meta?.skills.length) {
          send({ type: 'workspace', ...augmentation.meta });
        }
      }

      // Every feature that wants to influence the prompt CONTRIBUTES here
      // instead of spreading its own systemPrompt/extraContext into the call —
      // otherwise a request that is code mode AND has attachments AND used the
      // web would silently keep only whichever spread came last. See
      // server/contextAssembly.js for the ordering and budget rules.
      const context = assembleCouncilContext([
        // SEAM (feat/memory): history is a contribution like any other, so it
        // can never silently displace an attachment — and vice versa.
        history.contribution,
        isCode && {
          source: 'code',
          systemPrompt: buildCodeSystemPrompt(validated.language),
          extraContext: buildCodeContext(validated.language),
        },
        isNotes && {
          source: 'notes',
          systemPrompt: buildNotesSystemPrompt(validated.notesFormat),
          extraContext: buildNotesContext(validated.notesFormat, validated.notesSubject ?? null),
        },
        // Rewrite contributes a systemPrompt only; the text it rewrites rides
        // in the user turn. See server/rewriteMode.js for why.
        isRewrite && buildRewriteContribution(),
        attachments.context && { source: 'attachments', extraContext: attachments.context },
        (augmentation.systemPrompt || augmentation.extraContext) && {
          source: 'workspace',
          systemPrompt: augmentation.systemPrompt,
          extraContext: augmentation.extraContext,
        },
        webContext?.ok && {
          source: 'web',
          systemPrompt: webContext.systemPrompt,
          extraContext: webContext.extraContext,
        },
      ], { reservedBudgets: { history: HISTORY_BUDGET_CHARS } });

      // Pre-`status` provenance event — see the SSE EVENT TAXONOMY note above.
      // It describes an INPUT ("this answer was written with N earlier turns in
      // front of the panel, M of them dropped"), so it goes out early.
      if (history.contribution) {
        send({ type: 'memory', conversationId, turn: turnIndex, ...history.meta });
      }

      const councilQuestion = isRewrite
        ? buildRewriteQuestion(rewriteSource, validated.message)
        : validated.message;

      // MERGE NOTE (feat/synth + feat/memory). Persistence lives in ONE
      // closure called from BOTH exits of this route — the fast-mode early
      // return below and the council path at the bottom. It used to be a
      // block at the bottom only, which the fast-mode `return` jumped clean
      // over: a fast turn inside a remembered conversation wrote nothing,
      // leaving a hole in the transcript and a turnIndex that skipped a
      // number. See the `fast mode inside a conversation` tests.
      //
      // `content` is passed in rather than read off `result` because the two
      // callers disagree about where the answer lives: the council path must
      // persist synth's `finalContent` (the judge's answer when it replaced
      // the winner), NOT `result.winner.content`, or the transcript the next
      // turn replays would be a different answer from the one the user read.
      const persistTurn = ({ result, content }) => {
        if (!conversationId) return;
        try {
          conversationStore.appendMessage({
            conversationId,
            turn: turnIndex,
            role: 'user',
            content: validated.message,
            // Recorded, not replayed: the extracted text is gone with the
            // upload TTL, but the models are told the file existed. §7.
            ...(attachedFiles.length
              ? { meta: { attachments: attachedFiles.map((f) => f.name).filter(Boolean) } }
              : {}),
          });
          if (result.ok) {
            conversationStore.appendMessage({
              conversationId,
              turn: turnIndex,
              role: 'assistant',
              content,
              meta: {
                // Fast mode has no panel, so there is no agent number to
                // record; absent-key rather than a lying zero.
                ...(result.winner?.agentNumber === undefined
                  ? {}
                  : { agentNumber: result.winner.agentNumber }),
                // Says WHERE this text came from, so a transcript read back
                // later is not ambiguous about whether the judge wrote it.
                ...(result.synthesis?.used ? { synthesised: true } : {}),
                ...(result.council === false ? { council: false } : {}),
              },
            });
          }
          conversationStore.recordRun({
            conversationId,
            turn: turnIndex,
            mode: validated.mode ?? 'chat',
            ok: Boolean(result.ok),
            result,
            flags: {
              ...(validated.language ? { language: validated.language } : {}),
              ...(validated.notesFormat ? { notesFormat: validated.notesFormat } : {}),
              ...(wantsScreen ? { screen: true } : {}),
              ...(wantsWeb ? { web: true } : {}),
              ...(images.length ? { images: images.length } : {}),
              ...(attachedFiles.length ? { attachments: attachedFiles.length } : {}),
              ...(validated.workspaceId ? { workspace: true } : {}),
              ...(validated.skillIds?.length ? { skills: validated.skillIds.length } : {}),
              ...(history.meta.includedTurns ? { historyTurns: history.meta.includedTurns } : {}),
              // The +1 judge call is a real cost on the same quota the panel
              // spends, so /api/usage must be able to see it.
              ...(result.synthesis ? { synthesis: Boolean(result.synthesis.used) } : {}),
            },
          });
          // First message in a fresh conversation names it. Derived from the
          // text, never a model call — see docs/MEMORY.md §9.
          if (turnIndex === 0) {
            const conv = conversationStore.get(conversationId, { includeRuns: false });
            if (conv && (!conv.title || conv.title === 'New chat')) {
              conversationStore.rename(conversationId, deriveTitle(validated.message));
            }
          }
        } catch (err) {
          console.error('[memory] failed to persist turn:', err);
        }
      };

      // SEAM (feat/synth). Fast mode short-circuits the whole council: one
      // call, no fan-out, no scoring, no synthesis. The assembled `context`
      // still applies, so attachments/workspace/web behave the same — fast
      // mode trades the panel for speed, not the grounding.
      //
      // MERGE NOTE (feat/memory): it does NOT short-circuit memory. A fast
      // turn is still a turn the user had, it already read the conversation's
      // history above (the same reserved-budget contribution the council
      // gets), and the next turn must be able to see it. So it persists
      // through the same path, with `mode: 'fast'` on the run row and no
      // matrix — recordRun already tolerates a result with no panel.
      if (validated.mode === 'fast') {
        const fast = await runFast({
          question: councilQuestion,
          images,
          config: { baseUrl, apiKey },
          systemPrompt: context.systemPrompt,
          extraContext: context.extraContext,
          onEvent: send,
        });
        persistTurn({ result: fast, content: fast.ok ? fast.winner.content : null });
        send({ type: 'result', result: fast });
        return;
      }

      // SEAM (feat/synth): hoisted out of the runCouncil() call (it used to be
      // spread inline) so the synthesis pass can be handed the IDENTICAL
      // object — the safety comparison is only meaningful if the judge's
      // answer is scored on exactly the criteria the panel was scored on.
      const scoring = {
        // ONE `scoring` object, assembled once. Two independent axes, exactly
        // as criteriaFor() composes them: MODE picks the base criteria set
        // (code or notes), and screening layers `naturalness` on top of
        // whichever base that is. A notes run with the screen toggle on is a
        // legitimate request and gets both.
        //
        // Notes scoring measures the answer AGAINST the material it was
        // written from, so the assembled context (minus notes' own directive)
        // is handed to the criteria factory to close over.
        //
        // Absent entirely when none of the three applies, so an ordinary chat
        // run still reaches scoreAndRank with `{}` exactly as before.
        ...(isCode ? { mode: 'code', language: validated.language } : {}),
        ...(isNotes
          ? {
              mode: 'notes',
              notesFormat: validated.notesFormat,
              sourceText: sourceMaterialFor(attachments, augmentation, webContext),
            }
          : {}),
        ...(wantsScreen ? { naturalness: true } : {}),
      };

      const result = await runCouncil({
        question: councilQuestion,
        images,
        config: { baseUrl, apiKey, models: panel },
        systemPrompt: context.systemPrompt,
        extraContext: context.extraContext,
        // Absent entirely when none of the three applies, so an ordinary chat
        // run still reaches scoreAndRank with `{}` exactly as before.
        ...(isCode || isNotes || wantsScreen ? { scoring } : {}),
        onEvent: send,
      });

      // SEAM (feat/synth). The optional judge pass. It runs AFTER ranking and
      // never throws: on any failure — no quorum, judge unreachable/429/
      // timeout, or a synthesised answer that scores below the winner — it
      // returns used:false and the pick-best winner stands. See
      // server/synthesis.js for the safety property.
      if (wantsSynthesis && result.ok) {
        result.synthesis = await runSynthesis({
          question: councilQuestion,
          matrix: result.matrix,
          winner: result.winner,
          config: { baseUrl, apiKey },
          systemPrompt: context.systemPrompt,
          extraContext: context.extraContext,
          scoring,
          onEvent: send,
        });
      }

      // THE ANSWER THE USER READS. Every payload derived from "the answer"
      // below (code blocks, the notes document, the screening card, the
      // rewrite before/after) must be derived from THIS, not from
      // result.winner.content — otherwise a synthesised run would show the
      // user one answer and a set of parsed code files from a different one.
      // result.winner is deliberately left untouched so the scoring matrix
      // stays exactly the panel's.
      const finalContent = result.ok
        ? (result.synthesis?.used ? result.synthesis.content : result.winner.content)
        : null;

      // Attach the parsed files to the final `result` payload rather than
      // inventing a new SSE event — other branches are adding events and the
      // fewer new names, the fewer merge collisions.
      if (isCode && result.ok) {
        const { prose, blocks } = extractCodeBlocks(finalContent);
        result.code = {
          mode: 'code',
          requestedLanguage: validated.language,
          prose,
          blocks: withFileNames(blocks),
          // Restated on the wire so no client ever assumes otherwise.
          executed: false,
        };
      }

      // Structured output derived from the winning answer, attached to the
      // existing `result` event — the code-mode pattern. See the SSE EVENT
      // TAXONOMY note above.
      if (isNotes && result.ok) {
        result.notes = buildNotesDocument(finalContent, {
          format: validated.notesFormat,
          subject: validated.notesSubject ?? null,
        });
      }

      // Screening output rides on `result` rather than getting its own SSE
      // event — it is derived FROM the winning answer, so it cannot exist
      // until the answer does. Same rule as code mode's parsed blocks; see the
      // SSE EVENT TAXONOMY note above.
      if (wantsScreen && result.ok) {
        const winner = runDetection(finalContent);
        result.screening = {
          ...winner,
          // The naturalness criterion already scored every panel answer, so
          // this is the SAME number the ranking used — a per-agent column,
          // not a second opinion that could disagree with the matrix.
          panel: result.matrix.map((m) => ({
            agentNumber: m.agentNumber,
            rank: m.rank,
            humanConfidencePct: m.criteriaScores.naturalness,
            band: bandFor(m.criteriaScores.naturalness),
          })),
          // Restated on the wire. A client that renders only the percentage is
          // rendering it wrong, and these two keys are how it finds out.
          heuristic: true,
          predictsThirdPartyDetectors: false,
        };
      }

      if (isRewrite && result.ok) {
        const before = runDetection(rewriteSource.text);
        const after = result.screening;
        result.rewrite = {
          mode: 'rewrite',
          origin: rewriteSource.origin,
          sourceChars: rewriteSource.chars,
          truncated: rewriteSource.truncated,
          before: {
            humanConfidencePct: before.humanConfidencePct,
            band: before.band,
            needsReview: before.needsReview,
            wordCount: before.wordCount,
            signals: before.signals,
          },
          after: {
            humanConfidencePct: after.humanConfidencePct,
            band: after.band,
            needsReview: after.needsReview,
            wordCount: after.wordCount,
            signals: after.signals,
          },
          deltaPct: after.humanConfidencePct - before.humanConfidencePct,
          // Both numbers come from the same heuristic, so the DELTA is the
          // only part worth reading: "this draft has fewer of the formulaic
          // tells the screen looks for than the original did". It is not
          // evidence about authorship and not a prediction about any other
          // tool's verdict.
          heuristic: true,
          predictsThirdPartyDetectors: false,
          shortSample: before.wordCount < MEANINGFUL_SOURCE_WORDS,
        };
      }

      // SEAM (feat/memory): persist AFTER the run, and never let a storage
      // failure cost the user an answer they already waited for — the result
      // event goes out either way.
      //
      // MERGE NOTE (feat/synth): `finalContent`, not `result.winner.content`.
      // When the judge's synthesis replaced the winner, THAT is the text the
      // user read, so that is the text the transcript must hold — otherwise
      // the next turn's history would quote an answer nobody was ever shown.
      persistTurn({ result, content: finalContent });

      send({ type: 'result', result });
    } catch (err) {
      console.error('[chat] council run failed:', err);
      send({ type: 'error', message: String(err?.message ?? err) });
    } finally {
      if (!res.writableEnded) res.end();
    }
  }),
);

/**
 * Validates an /api/screen body. Same `{ value } | { error: { status, body } }`
 * contract as validateChatRequest and validateImageRequest, hence pure and
 * unit-testable.
 */
export function validateScreenRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: { status: 400, body: { error: 'invalid_body', message: 'Request body must be a JSON object.' } } };
  }
  const { text } = body;
  if (typeof text !== 'string') {
    return { error: { status: 400, body: { error: 'invalid_text', message: 'text is required and must be a string.' } } };
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return { error: { status: 400, body: { error: 'empty_text', message: 'text must not be empty.' } } };
  }
  if (trimmed.length > MAX_SCREEN_CHARS) {
    return {
      error: {
        status: 413,
        body: {
          error: 'text_too_long',
          message: `text must be ${MAX_SCREEN_CHARS} characters or fewer (got ${trimmed.length}).`,
        },
      },
    };
  }
  return { text: trimmed };
}

// Screen a piece of text on its own, with no council run behind it. Plain
// JSON in, plain JSON out: the detector is fully offline and synchronous, so
// there is nothing to stream and no upstream call to make.
app.post('/api/screen', (req, res) => {
  const validated = validateScreenRequest(req.body ?? null);
  if (validated.error) return res.status(validated.error.status).json(validated.error.body);
  if (limited(screenLimiter, req, res, 'screening requests')) return;

  const report = runDetection(validated.text);
  res.json({
    ok: true,
    ...report,
    // Not decoration, and not removable: a bare percentage handed to a caller
    // with no context is the exact misuse this feature has to avoid.
    heuristic: true,
    predictsThirdPartyDetectors: false,
    disclaimer:
      'A heuristic over documented AI-writing tells, not a verdict on authorship. ' +
      'AI-detection heuristics misfire most on non-native English, formal or technical registers, ' +
      'templated documents and short samples. This score is not calibrated against, and predicts ' +
      'nothing about, any third-party detector.',
  });
});

/**
 * Validates an /api/image body. Same shape and same contract as
 * validateChatRequest — `{ prompt }` or `{ error: { status, body } }` — so the
 * two endpoints report bad input identically. Pure, hence unit-testable.
 */
export function validateImageRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: { status: 400, body: { error: 'invalid_body', message: 'Request body must be a JSON object.' } } };
  }
  const { prompt } = body;
  if (typeof prompt !== 'string') {
    return {
      error: { status: 400, body: { error: 'invalid_prompt', message: 'prompt is required and must be a string.' } },
    };
  }
  const trimmed = prompt.trim();
  if (!trimmed) {
    return { error: { status: 400, body: { error: 'empty_prompt', message: 'prompt must not be empty.' } } };
  }
  if (trimmed.length > MAX_IMAGE_PROMPT_CHARS) {
    return {
      error: {
        status: 413,
        body: {
          error: 'prompt_too_long',
          message: `prompt must be ${MAX_IMAGE_PROMPT_CHARS} characters or fewer (got ${trimmed.length}).`,
        },
      },
    };
  }
  return { prompt: trimmed };
}

// Single routed image request — NO council fan-out. See imageClient.js for why.
// Plain JSON in, plain JSON out: unlike /api/chat there is nothing to stream,
// since an image arrives in one piece or not at all.
app.post(
  '/api/image',
  asyncRoute(async (req, res) => {
    const validated = validateImageRequest(req.body ?? null);
    if (validated.error) {
      return res.status(validated.error.status).json(validated.error.body);
    }

    const limit = imageLimiter.hit(resolveClientIp(req, { trustProxy: TRUST_PROXY, clientIpHeader: CLIENT_IP_HEADER }));
    res.setHeader('X-RateLimit-Limit', String(IMAGE_RATE_LIMIT_MAX));
    res.setHeader('X-RateLimit-Remaining', String(limit.remaining));
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      return res.status(429).json({
        error: 'rate_limited',
        message: `Too many image requests. Try again in ${limit.retryAfterSeconds}s.`,
      });
    }

    const baseUrl = process.env.FREELLMAPI_BASE_URL;
    const apiKey = process.env.FREELLMAPI_API_KEY;
    if (!baseUrl || !apiKey) {
      return res.status(503).json({
        error: 'not_configured',
        message: 'Set FREELLMAPI_BASE_URL and FREELLMAPI_API_KEY in .env — see README setup.',
      });
    }

    const result = await generateImage({ baseUrl, apiKey, prompt: validated.prompt });

    if (!result.ok) {
      // The sanitised upstream detail is for the operator's log only; the
      // client gets a fixed message from describeImageFailure and nothing else.
      console.error(`[image] generation failed (${result.errorCode}): ${result.error}`);
      const failure = describeImageFailure(result.errorCode);
      return res.status(failure.status).json({ ...failure.body, errorCode: result.errorCode });
    }

    res.json({
      ok: true,
      dataUrl: result.dataUrl,
      mimeType: result.mimeType,
      bytes: result.bytes,
      model: result.model,
      latencyMs: result.latencyMs,
    });
  }),
);

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'not_found', message: `No such endpoint: ${req.method} ${req.path}` });
  }
  res.status(404).type('text/plain').send('Not found');
});

// Final safety net: any error escaping a route becomes a JSON 500 rather
// than an HTML stack trace or a hung request.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[server] unhandled error:', err);
  if (res.headersSent) return res.end();
  res.status(500).json({ error: 'internal_error', message: 'Something went wrong handling that request.' });
});

// Skip listening when imported by tests.
if (process.env.NODE_ENV !== 'test') {
  const server = app.listen(PORT, () => {
    console.log(`llm-council listening on http://localhost:${PORT}`);
    // Say the cross-origin posture out loud at boot: "closed" is the default
    // and an operator who thinks they opened it should find out here, not from
    // a browser console on a page they cannot debug.
    if (corsMiddleware.enabled) {
      console.log(
        `[cors] cross-origin API access ENABLED for: ${corsMiddleware.origins.join(', ') || '(none)'}` +
          (corsMiddleware.allowNullOrigin ? ' + the null origin (file:// pages — CORS_ALLOW_NULL_ORIGIN=true)' : ''),
      );
    } else {
      console.log('[cors] cross-origin API access is closed (same-origin only). Set CORS_ALLOWED_ORIGINS to open it.');
    }
  });

  // Platforms like Fly send SIGTERM on deploy/scale-down. Stop accepting new
  // connections, let in-flight council runs finish, and only hard-exit if
  // something is still hanging well past that.
  const shutdown = (signal) => {
    console.log(`[server] ${signal} received — shutting down`);
    const force = setTimeout(() => {
      console.error('[server] forced exit after shutdown timeout');
      process.exit(1);
    }, 30_000);
    force.unref();
    // Idle keep-alive sockets would otherwise hold close() open.
    server.closeIdleConnections?.();
    server.close(() => {
      clearTimeout(force);
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export { app };

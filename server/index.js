import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { runCouncil } from './council.js';
import { createRateLimiter } from './rateLimit.js';
import { resolveTrustProxy, resolveClientIpHeader, resolveClientIp } from './clientIp.js';
import { probeRouter } from './freellmapiClient.js';
import { registry } from './workspace/registry.js';
import { ingestFromGitUrl, ingestFromArchive, MAX_UPLOAD_BYTES } from './workspace/ingest.js';
import { validateGitUrl } from './workspace/gitUrl.js';
import { sniffArchiveKind } from './workspace/archive.js';
import { buildChatAugmentation } from './workspace/chatContext.js';
import { distillSkill, estimateSkillBytes, SKILL_LIMITS } from './workspace/skills.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4000;

// A council question fans out to every configured model, so an oversized
// prompt is multiplied by ~28 upstream calls. Cap it well before that.
const MAX_MESSAGE_CHARS = Number(process.env.MAX_MESSAGE_CHARS) || 4000;
const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || '64kb';
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 10;
const MAX_SKILLS_PER_CHAT = Number(process.env.MAX_SKILLS_PER_CHAT) || 4;

// Ingesting a repo spawns a git process and holds a temp checkout, so it gets
// its own, tighter bucket rather than sharing the council's.
const INGEST_RATE_LIMIT_MAX = Number(process.env.INGEST_RATE_LIMIT_MAX) || 5;

const chatLimiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: RATE_LIMIT_MAX });
// /api/skill runs a full council round, so it draws on the same budget as chat
// — a separate instance, but the same size, because the upstream cost is the same.
const skillLimiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: RATE_LIMIT_MAX });
const ingestLimiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: INGEST_RATE_LIMIT_MAX });

/** Test seam: reset every limiter bucket between cases. */
export function resetRateLimiters() {
  chatLimiter.reset?.();
  skillLimiter.reset?.();
  ingestLimiter.reset?.();
}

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
      // MERGE NOTE (feat/workspace): four fields added to this literal.
      workspacesEnabled: true,
      maxUploadBytes: MAX_UPLOAD_BYTES,
      maxSkillsPerChat: MAX_SKILLS_PER_CHAT,
      workspacesEphemeral: true,
    });
  }),
);

/**
 * Validates an /api/chat body. Returns either `{ message }` or
 * `{ error: { status, body } }` describing the 4xx to send — kept pure so
 * it is unit-testable without a live server.
 */
export function validateChatRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: { status: 400, body: { error: 'invalid_body', message: 'Request body must be a JSON object.' } } };
  }
  const { message, workspaceId, skillIds } = body;
  if (typeof message !== 'string') {
    return {
      error: {
        status: 400,
        body: { error: 'invalid_message', message: 'message is required and must be a string.' },
      },
    };
  }
  const trimmed = message.trim();
  if (!trimmed) {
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
  // MERGE NOTE (feat/workspace): workspaceId / skillIds use the ABSENT-KEY
  // optional convention — a plain `{ message }` request still validates to
  // exactly `{ message }`, so the existing exact-shape toEqual assertions in
  // tests/validateChatRequest.test.js keep passing untouched. Sibling branches
  // that add always-present keys will conflict here; this convention was chosen
  // because it is the only one that leaves the base tests green.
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
    if (!skillIds.every((s) => typeof s === 'string' && s.trim() && s.length <= 128)) {
      return { error: { status: 400, body: { error: 'invalid_skill_ids', message: 'Every skillId must be a non-empty string.' } } };
    }
    normalisedSkillIds = [...new Set(skillIds)];
  }

  return {
    message: trimmed,
    ...(workspaceId === undefined ? {} : { workspaceId: workspaceId.trim() }),
    ...(normalisedSkillIds === undefined ? {} : { skillIds: normalisedSkillIds }),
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
  limit: MAX_UPLOAD_BYTES,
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

    try {
      // MERGE NOTE (feat/workspace): this is the shared seam. We add exactly
      // two things — an augmentation step before the call, and systemPrompt /
      // extraContext spread into it. Both are params runCouncil already
      // accepted; council.js is unchanged by this branch.
      let augmentation = { systemPrompt: undefined, extraContext: undefined, meta: null };
      if (validated.workspaceId || validated.skillIds?.length) {
        augmentation = buildChatAugmentation({
          registry,
          workspaceId: validated.workspaceId,
          skillIds: validated.skillIds ?? [],
          question: validated.message,
          onEvent: send,
        });
        // SSE EVENT CONVENTION (feat/workspace): a dedicated `workspace` event
        // emitted before the council starts, matching how feat/files
        // ("attachments"), feat/vision ("vision") and feat/web ("sources") each
        // added their own pre-status event. It carries which files were read and
        // whether the budget truncated, so the UI can show provenance while the
        // answer is still being scored — attaching it to `result` (feat/code's
        // choice) would make it arrive only at the very end.
        if (augmentation.meta?.workspace || augmentation.meta?.skills.length) {
          send({ type: 'workspace', ...augmentation.meta });
        }
      }

      const result = await runCouncil({
        question: validated.message,
        config: { baseUrl, apiKey, models },
        systemPrompt: augmentation.systemPrompt,
        extraContext: augmentation.extraContext,
        onEvent: send,
      });
      send({ type: 'result', result });
    } catch (err) {
      console.error('[chat] council run failed:', err);
      send({ type: 'error', message: String(err?.message ?? err) });
    } finally {
      if (!res.writableEnded) res.end();
    }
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

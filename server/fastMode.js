// Fast mode: ONE model call instead of the 28-way council fan-out.
//
// No fan-out, no scoring matrix, no synthesis — the answer that comes back is
// the answer the user gets, and the payload says `council: false` so no client
// ever renders a ranking for a single response.
//
// WHICH MODEL
// -----------
// FreeLLMAPI exposes its routing strategies as VIRTUAL MODEL IDS, and this
// build does support the speed axis. Verified in the checked-out router
// source rather than assumed:
//
//   * server/src/routes/proxy.ts `isAutoModel()` accepts `auto` and any
//     `auto:<suffix>`, and routes it through `resolveRoutingChain()`.
//   * server/src/services/router.ts `GLOBAL_SORT_ALIASES` maps
//     fast|fastest|speed → the 'fast' global sort, and `getChainByGlobalSort`
//     orders EVERY enabled model by the router's own live measurements
//     (throughput and time-to-first-byte) rather than by the configured chain.
//   * docs/api.md documents `auto:fast` as "favor measured speed".
//
// So we use the router's own live speed scoring instead of reimplementing
// latency tracking here — it sees every request from every client, we only see
// ours. One caveat worth knowing: GET /v1/models advertises only the `auto`
// and `fusion` virtual ids, never `auto:fast`, so the catalog cannot be used
// to feature-detect this. An unknown `auto:<suffix>` is a 400 from the router
// (an unknown PROFILE name), which is why the call below falls back to plain
// `auto` once on a bad_request — a router without the speed axis still gets a
// single fast-ish answer instead of an error.

import { callAgentModel, toMessageContent, ErrorCodes } from './freellmapiClient.js';

/**
 * The virtual model fast mode asks for. FAST_MODEL overrides it — set it to a
 * pinned catalog id if you would rather name the model yourself.
 */
export const FAST_MODEL = process.env.FAST_MODEL || 'auto:fast';

/** What we retry with when the router does not know the requested strategy. */
export const FAST_FALLBACK_MODEL = 'auto';

/**
 * Answers with a single model call.
 *
 * Takes the same `systemPrompt` / `extraContext` the council would have used,
 * so attachments, workspace files and web sources still apply — fast mode
 * trades the panel for speed, not the context.
 *
 * Never throws. Returns `{ ok: true, council: false, ... }` or
 * `{ ok: false, council: false, error, errorCode }`.
 */
export async function runFast({
  question,
  images,
  config,
  systemPrompt,
  extraContext,
  model = FAST_MODEL,
  callModel = callAgentModel,
  onEvent,
}) {
  const emit = (type, data) => onEvent?.({ type, ...data });
  const { baseUrl, apiKey } = config;

  const messages = [
    ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
    ...(extraContext ? [{ role: 'system', content: extraContext }] : []),
    { role: 'user', content: toMessageContent(question, images) },
  ];

  emit('status', { message: 'Fast mode — asking one model…' });

  let attempted = [model];
  let res = await callModel({ baseUrl, apiKey, model, messages });

  // The router 400s on an `auto:<suffix>` it does not recognise (it reads the
  // suffix as a routing-profile name). That is a deployment difference, not a
  // user error, so degrade to plain `auto` rather than failing the question.
  if (!res.ok && res.errorCode === ErrorCodes.BAD_REQUEST && model !== FAST_FALLBACK_MODEL) {
    emit('status', { message: `This router does not offer "${model}" — falling back to auto.` });
    attempted.push(FAST_FALLBACK_MODEL);
    res = await callModel({ baseUrl, apiKey, model: FAST_FALLBACK_MODEL, messages });
  }

  if (!res.ok) {
    return {
      ok: false,
      council: false,
      mode: 'fast',
      error: res.error,
      errorCode: res.errorCode,
      requestedModel: model,
      attemptedModels: attempted,
    };
  }

  emit('status', { message: 'Here we go.' });

  return {
    ok: true,
    council: false,
    mode: 'fast',
    // No panel, so these are stated rather than left for a client to guess.
    agentCount: 1,
    respondedCount: 1,
    failedCount: 0,
    scored: false,
    synthesised: false,
    requestedModel: model,
    attemptedModels: attempted,
    // Which model the router actually landed on, when it tells us.
    routedVia: res.routedVia ?? null,
    latencyMs: res.latencyMs,
    // Same key the council result uses, so the renderer has one path for
    // "the answer" — but with no rank/score, because nothing was ranked.
    winner: { content: res.content },
  };
}

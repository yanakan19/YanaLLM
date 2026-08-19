// Judge synthesis: an OPTIONAL extra pass that runs AFTER the council has
// scored and ranked. The top-N anonymised answers are handed to ONE judge
// model, which writes a single answer combining the best parts of them.
//
// Everything here is deliberately in its own module rather than in
// council.js/index.js: synthesis is opt-in, it must be removable, and the
// server route should only have to call one function.
//
// THE SAFETY PROPERTY
// -------------------
// The judge's answer is what the user actually reads, so a bad judge would
// make every answer worse. To stop that, the synthesised answer is scored
// with the SAME criteria set the panel was scored with (scoreAndRank →
// criteriaFor, including whatever mode-specific criteria and the naturalness
// layer were active for this run), and if it comes out BELOW the original
// winner's total we return the original winner and say so in the payload.
// Synthesis can therefore only ever leave the answer the same or better on
// the measure this app already uses to choose an answer.
//
// That is also exactly why the judge is NOT streamed to the browser: we
// cannot decide whether to keep the judge's answer until we have all of it
// and have scored it, and streaming would have committed us to it token one.
// See docs/ARCHITECTURE.md.

import { callAgentModel } from './freellmapiClient.js';
import { scoreAndRank } from './scoring.js';

/**
 * Which model judges.
 *
 * DEFAULT `auto:smart`. FreeLLMAPI resolves `auto:<axis>` against its own live
 * per-model scores and walks the whole ordered chain on failure
 * (server/src/services/router.ts, GLOBAL_SORT_ALIASES + resolveRoutingChain),
 * so `auto:smart` means "the strongest model that can actually serve this
 * request right now", with automatic fail-over. The two alternatives are
 * worse for this job:
 *
 *   * A pinned model id is a single point of failure — when that one provider
 *     is rate-limited (routine on a free tier) synthesis just dies, and the
 *     pin also goes stale as the catalog changes.
 *   * The top-ranked PANEL member is tempting but wrong: our ranking is a
 *     local text heuristic (structure, concision, keyword overlap). Scoring
 *     highest on those says the answer is well-shaped, not that the model
 *     behind it is the best synthesiser — and the panel member has already
 *     shown us its best on this question.
 *
 * Override with JUDGE_MODEL (any catalog id, `auto`, `auto:smart`, …).
 */
export const JUDGE_MODEL = process.env.JUDGE_MODEL || 'auto:smart';

/**
 * How many top-ranked answers the judge reads.
 *
 * DEFAULT 3. Synthesising all 28 is a very large prompt on a free tier and
 * mostly redundant — panel answers to the same question overlap heavily, so
 * the marginal new content falls off fast after the first few, while the
 * prompt (and the odds of hitting a context limit or a token quota) keeps
 * growing linearly. Three is also enough for the judge to see a genuine
 * disagreement and resolve it, which two cannot reliably do. FreeLLMAPI's own
 * fusion defaults its panel to 4 for the same reason; we take one fewer
 * because our candidates are already the top of a 28-way ranking rather than
 * an unranked panel.
 *
 * SYNTHESIS_TOP_N overrides, clamped to 2..8.
 */
export const SYNTHESIS_TOP_N = clampTopN(process.env.SYNTHESIS_TOP_N);

/** Global operator default for the flag. SYNTHESIS_ENABLED=true turns it on. */
export const SYNTHESIS_ENABLED_BY_DEFAULT =
  String(process.env.SYNTHESIS_ENABLED ?? '').trim().toLowerCase() === 'true';

/** Below this many successful panel answers there is nothing to combine. */
export const SYNTHESIS_QUORUM = 2;

export function clampTopN(raw, fallback = 3) {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(2, Math.min(8, n));
}

const JUDGE_SYSTEM_PROMPT =
  'You are the final author of a single answer. Several assistants each independently answered the ' +
  "user's question; their answers are given to you anonymised as \"Response 1\", \"Response 2\", and so on. " +
  'You do not know which model wrote which, and it does not matter — judge the content only. ' +
  'IMPORTANT: the user will NEVER see those individual responses. They only ever see what you write, so your ' +
  'answer must be COMPLETE and fully stand-alone. ' +
  'Take the best parts of every response, combine the correct and most useful ideas into one coherent whole, ' +
  'resolve contradictions by working out which is actually right rather than averaging or listing both, and ' +
  'fill in anything they all missed. Then write it out from scratch, in your own words, as one clear, ' +
  'well-structured, self-contained answer. ' +
  'Do not mention that other answers exist, do not refer to "Response 1/2/3", do not compare them, and do not ' +
  'describe your process — just give the final answer directly.';

/**
 * The top N entries of an already-ranked matrix, with non-empty content.
 * Returns the matrix rows themselves (rank/agentNumber intact) so the caller
 * can report exactly which answers went in.
 */
export function selectTopN(matrix, n = SYNTHESIS_TOP_N) {
  return (matrix ?? []).filter((m) => typeof m?.content === 'string' && m.content.trim()).slice(0, Math.max(0, n));
}

/**
 * Builds the judge's messages.
 *
 * ANONYMISATION IS THE POINT: nothing in here carries a model id, a provider
 * name, an agent number or a score. Candidates are relabelled "Response 1..N"
 * in RANK ORDER, and the judge is never told that Response 1 was ranked first
 * — that would reintroduce exactly the deference to authority that anonymity
 * is there to remove.
 *
 * The original system prompt and extra context (attachments, web sources,
 * workspace files, the code/notes directive) are carried through, so the
 * judge writes under the same instructions and with the same grounding the
 * panel had.
 */
export function buildJudgeMessages({ question, candidates, systemPrompt, extraContext }) {
  const block = candidates
    .map((c, i) => `--- Response ${i + 1} ---\n${c.content}`)
    .join('\n\n');

  return [
    { role: 'system', content: JUDGE_SYSTEM_PROMPT },
    ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
    ...(extraContext ? [{ role: 'system', content: extraContext }] : []),
    {
      role: 'user',
      content:
        `My question:\n${question}\n\n` +
        `Here are ${candidates.length} independent answers to it:\n\n${block}\n\n` +
        'Take the best parts of these and write one complete, self-contained answer to my question in your own ' +
        'words. I will only ever see your answer, not these, so do not refer to them.',
    },
  ];
}

/**
 * Runs the synthesis pass over a successful council result.
 *
 * NEVER THROWS and never rejects the request: every failure path — no quorum,
 * judge unreachable, 429, timeout, empty completion, or a synthesised answer
 * that scores below the original winner — returns `used: false` with a
 * machine-readable `fallback.reason`, and the caller keeps the pick-best
 * winner. Judge failures are classified by freellmapiClient.js's existing
 * ErrorCodes, so a rate-limited judge is distinguishable from a dead router.
 *
 * `callModel` is injectable purely so tests can stub the judge.
 *
 * Returns the payload that rides on the `result` event as `result.synthesis`.
 */
export async function runSynthesis({
  question,
  matrix,
  winner,
  config,
  systemPrompt,
  extraContext,
  scoring = {},
  topN = SYNTHESIS_TOP_N,
  judgeModel = JUDGE_MODEL,
  callModel = callAgentModel,
  onEvent,
}) {
  const emit = (type, data) => onEvent?.({ type, ...data });

  const base = {
    attempted: true,
    used: false,
    judgeModel,
    topN,
    quorum: SYNTHESIS_QUORUM,
    winnerScore: winner?.totalScore ?? null,
    synthesisScore: null,
    sources: [],
    // Restated on the wire so no client has to infer it: the comparison below
    // is the same local heuristic that ranked the panel, not a second model's
    // opinion, and it measures answer SHAPE, not correctness.
    heuristic: true,
  };

  const candidates = selectTopN(matrix, topN);
  if (candidates.length < SYNTHESIS_QUORUM) {
    return {
      ...base,
      fallback: {
        reason: 'insufficient_panel',
        detail: `Synthesis needs at least ${SYNTHESIS_QUORUM} answers to combine; ${candidates.length} were available.`,
      },
    };
  }

  // "Response N" is the ONLY identity the judge sees; this map is for the
  // payload so a human inspecting the run afterwards can tell which agents
  // were fed in, without that ever having reached the judge.
  const sources = candidates.map((c, i) => ({
    label: `Response ${i + 1}`,
    agentNumber: c.agentNumber,
    rank: c.rank,
    score: c.totalScore,
  }));

  emit('status', {
    message: `Synthesising the best answer from the top ${candidates.length}…`,
  });

  const messages = buildJudgeMessages({ question, candidates, systemPrompt, extraContext });
  const judged = await callModel({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: judgeModel,
    messages,
  });

  if (!judged?.ok) {
    emit('status', { message: 'The judge could not answer — keeping the top-ranked answer.' });
    return {
      ...base,
      sources,
      fallback: {
        reason: 'judge_failed',
        detail: judged?.error ?? 'the judge model returned nothing usable',
        ...(judged?.errorCode ? { errorCode: judged.errorCode } : {}),
      },
    };
  }

  // THE SAFETY CHECK. Same question, same criteria set (`scoring` is the very
  // object the panel was scored with), so the two totals are directly
  // comparable numbers on the same scale.
  const { matrix: judgeMatrix } = scoreAndRank(question, [{ agentNumber: 0, content: judged.content }], scoring);
  const synthesised = judgeMatrix[0];
  const winnerScore = winner?.totalScore ?? -Infinity;

  // STRICTLY worse loses. A tie is kept: the judge answer is at least as good
  // on every measure the app uses to choose, and it is the one the extra call
  // was spent on. Only a real regression triggers the fallback.
  if (synthesised.totalScore < winnerScore) {
    emit('status', { message: 'The synthesised answer scored worse — keeping the original winner.' });
    return {
      ...base,
      sources,
      synthesisScore: synthesised.totalScore,
      criteriaScores: synthesised.criteriaScores,
      fallback: {
        reason: 'scored_worse',
        detail:
          `The synthesised answer scored ${synthesised.totalScore} against the winner's ${winnerScore} ` +
          'on the same criteria, so the original winner was returned instead.',
        delta: Math.round((synthesised.totalScore - winnerScore) * 10) / 10,
      },
    };
  }

  return {
    ...base,
    used: true,
    sources,
    content: judged.content,
    synthesisScore: synthesised.totalScore,
    criteriaScores: synthesised.criteriaScores,
    delta: Math.round((synthesised.totalScore - winnerScore) * 10) / 10,
    routedVia: judged.routedVia ?? judgeModel,
    latencyMs: judged.latencyMs,
    fallback: null,
  };
}

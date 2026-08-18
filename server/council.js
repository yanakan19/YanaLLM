import { callAgentModel, toMessageContent } from './freellmapiClient.js';
import { scoreAndRank } from './scoring.js';

const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful, concise assistant. Answer directly and avoid padding.';

/**
 * Runs the full council: fans the prompt out to every configured agent model
 * (pinned, in parallel), scores+ranks the survivors, and returns the winner
 * plus the full anonymous scoring matrix. `onEvent` is called with splash /
 * progress events as they happen so the caller can stream them (SSE).
 *
 * `images` (base64 data URLs) turns the user turn into OpenAI multimodal
 * content parts. The caller is responsible for having narrowed `models` to
 * vision-capable ones first — this function does not filter the panel, because
 * capability lookup is a cached network concern that belongs one level up.
 *
 * To adapt this to your own domain: pass a custom `systemPrompt`, and/or
 * inject retrieved context by adding extra system messages before the user
 * turn (see the `extraContext` param) — this file itself stays generic.
 */
export async function runCouncil({ question, images, config, systemPrompt, extraContext, scoring, onEvent }) {
  const { baseUrl, apiKey, models } = config;
  const emit = (type, data) => onEvent?.({ type, ...data });

  emit('status', { message: 'Thinking…' });

  const messages = [
    { role: 'system', content: systemPrompt || DEFAULT_SYSTEM_PROMPT },
    ...(extraContext ? [{ role: 'system', content: extraContext }] : []),
    { role: 'user', content: toMessageContent(question, images) },
  ];

  const imageCount = Array.isArray(images) ? images.length : 0;
  emit('status', {
    message: imageCount
      ? `Consulting our ${models.length} vision-capable agent${models.length === 1 ? '' : 's'}…`
      : `Consulting our ${models.length} agents…`,
  });

  const settled = await Promise.allSettled(
    models.map((model, i) => {
      const agentNumber = i + 1;
      return callAgentModel({ baseUrl, apiKey, model, messages }).then((result) => {
        emit('agent', {
          agentNumber,
          ok: result.ok,
          ...(result.ok || !result.errorCode ? {} : { errorCode: result.errorCode }),
          message: result.ok ? `Agent ${agentNumber} has responded.` : `Agent ${agentNumber} could not respond.`,
        });
        return { agentNumber, ...result };
      });
    }),
  );

  const answers = settled.map((s) =>
    s.status === 'fulfilled' ? s.value : { ok: false, error: String(s.reason), errorCode: 'unknown' },
  );
  const successes = answers.filter((a) => a.ok);
  const failures = answers.filter((a) => !a.ok);

  // How many agents failed for each reason (timeout / auth_failure / …).
  // Lets a caller distinguish "the router is down" from "one flaky model".
  const failureCounts = {};
  for (const f of failures) {
    const code = f.errorCode ?? 'unknown';
    failureCounts[code] = (failureCounts[code] ?? 0) + 1;
  }

  if (successes.length === 0) {
    emit('status', { message: 'Every agent failed to respond — check your FreeLLMAPI router and keys.' });
    return { ok: false, error: 'no_agents_responded', answers, failureCounts };
  }

  emit('status', { message: 'Ranking responses anonymously…' });

  // `scoring` is optional and defaults to the standard text criteria; code
  // mode passes { mode: 'code', language } to swap in the code criteria.
  const { criteria, matrix } = scoreAndRank(
    question,
    successes.map((a) => ({ agentNumber: a.agentNumber, content: a.content })),
    scoring ?? {},
  );

  emit('status', { message: 'Here we go.' });

  return {
    ok: true,
    winner: matrix[0],
    criteria,
    matrix,
    agentCount: models.length,
    respondedCount: successes.length,
    failedCount: failures.length,
    failureCounts,
  };
}

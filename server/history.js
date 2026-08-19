/**
 * Renders a conversation into the ONE block of context every panel member
 * sees. This file is the whole of the "hard problem" decision described in
 * docs/MEMORY.md §1, and the reasoning is worth repeating here because the
 * shape of this string is the feature:
 *
 * The winning model CHANGES between turns. Turn 1 may be won by agent 9,
 * turn 2 by agent 3. So a history of `assistant` messages replayed to all 28
 * models would be telling 27 of them "you said this" about words they never
 * wrote — and models reason from their own prior turns, so they will defend
 * positions they never held. That corrupts the very ranking this app exists
 * to do.
 *
 * The alternative — each agent seeing only its OWN prior answers — makes the
 * 28 diverge into 28 private conversations, none of which matches the single
 * thread the user actually read. "Make that shorter" then refers to an answer
 * 27 agents cannot see.
 *
 * So: ONE canonical transcript, identical for every agent and identical to
 * what is on the user's screen, delivered as CONTEXT and labelled honestly.
 * Nobody is told they wrote anything.
 */

/** Reserved for history alone — NOT taken from CONTEXT_BUDGET_CHARS. */
export const HISTORY_BUDGET_CHARS = Number(process.env.HISTORY_BUDGET_CHARS) || 6000;
/** Per-message ceiling before the whole-turn dropping starts. */
export const HISTORY_MESSAGE_CHARS = Number(process.env.HISTORY_MESSAGE_CHARS) || 1200;
/** Absolute cap on replayed turns, however small they are. */
export const HISTORY_MAX_TURNS = Number(process.env.HISTORY_MAX_TURNS) || 20;

const HEADER = [
  'Conversation so far, between the user and this council.',
  '',
  'Read it as background: the answers below were chosen by an anonymous ranking',
  'from a panel of models, so an earlier answer is NOT necessarily one you wrote.',
  'Do not claim authorship of it, and do not contradict the user\'s own words.',
  'Continue the conversation naturally — the user\'s newest message follows.',
].join('\n');

const OMITTED = (n) => `[… ${n} earlier turn${n === 1 ? '' : 's'} omitted to fit the history budget]`;
const CUT = '\n[… turn truncated]';

const USER_LABEL = 'User:';
const ASSISTANT_LABEL = 'Assistant (the council\'s answer, chosen from the panel — not necessarily yours):';

function clip(text, limit) {
  const value = String(text ?? '').trim();
  if (value.length <= limit) return { text: value, truncated: false };
  if (limit <= CUT.length) return { text: CUT.trim(), truncated: true };
  return { text: value.slice(0, limit - CUT.length).trimEnd() + CUT, truncated: true };
}

/**
 * @param {Array<{role: string, content: string, turn?: number, meta?: object}>} messages
 *   Oldest first, exactly as the store returns them.
 * @param {{budgetChars?: number, messageChars?: number, maxTurns?: number}} [options]
 * @returns {{extraContext: string|undefined, meta: object}}
 */
export function buildHistoryContext(messages, options = {}) {
  const budgetChars = options.budgetChars ?? HISTORY_BUDGET_CHARS;
  const messageChars = options.messageChars ?? HISTORY_MESSAGE_CHARS;
  const maxTurns = options.maxTurns ?? HISTORY_MAX_TURNS;

  const usable = (messages ?? []).filter((m) => m && (m.role === 'user' || m.role === 'assistant') && m.content);
  if (usable.length === 0) {
    return { extraContext: undefined, meta: { turns: 0, includedTurns: 0, droppedTurns: 0, chars: 0, truncated: false } };
  }

  // Group by turn so a turn is dropped whole: half a turn (a question with no
  // answer, or an answer with no question) is worse than no turn at all.
  const byTurn = new Map();
  for (const m of usable) {
    const key = Number.isInteger(m.turn) ? m.turn : 0;
    if (!byTurn.has(key)) byTurn.set(key, []);
    byTurn.get(key).push(m);
  }
  const turns = [...byTurn.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list);
  const totalTurns = turns.length;

  const render = (turn) =>
    turn
      .map((m) => {
        const { text } = clip(m.content, messageChars);
        const attachments = m.meta?.attachments?.length
          ? `\n[the user attached: ${m.meta.attachments.join(', ')} — the file itself is no longer available]`
          : '';
        return `${m.role === 'user' ? USER_LABEL : ASSISTANT_LABEL}\n${text}${m.role === 'user' ? attachments : ''}`;
      })
      .join('\n\n');

  // Newest-first packing: the most recent turns are guaranteed to be present,
  // because they are the ones a follow-up actually refers to.
  const capped = turns.slice(-maxTurns);
  const kept = [];
  let used = HEADER.length + 2;
  for (let i = capped.length - 1; i >= 0; i -= 1) {
    const block = render(capped[i]);
    if (used + block.length + 2 > budgetChars && kept.length > 0) break;
    kept.unshift(block);
    used += block.length + 2;
  }

  const dropped = totalTurns - kept.length;
  const body = [HEADER, ...(dropped > 0 ? [OMITTED(dropped)] : []), ...kept].join('\n\n');
  // A single enormous turn can still exceed the budget on its own; cut it here
  // rather than handing assembleCouncilContext something oversized.
  const final = body.length > budgetChars ? clip(body, budgetChars).text : body;

  return {
    extraContext: final,
    meta: {
      turns: totalTurns,
      includedTurns: kept.length,
      droppedTurns: dropped,
      chars: final.length,
      budgetChars,
      truncated: dropped > 0 || final.length < body.length,
    },
  };
}

/**
 * The contribution handed to assembleCouncilContext. `source: 'history'` is
 * aliased into the `code` priority slot (a frame, like a mode directive) and
 * carries its OWN reserved budget, so it never competes with attachments,
 * workspace or web for the shared 24k.
 */
export function buildHistoryContribution(messages, options = {}) {
  const { extraContext, meta } = buildHistoryContext(messages, options);
  if (!extraContext) return { contribution: null, meta };
  return { contribution: { source: 'history', extraContext }, meta };
}

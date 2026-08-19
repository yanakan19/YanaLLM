/**
 * Composes the several independent context contributions that can land on one
 * /api/chat request into the single `systemPrompt` / `extraContext` pair that
 * runCouncil accepts.
 *
 * WHY THIS EXISTS. Five features grew a claim on the same two runCouncil
 * arguments: code mode (a directive on how to answer), file attachments,
 * workspace + skills, and web retrieval. Each one arrived on its own branch
 * spreading its own `{ systemPrompt, extraContext }` into the call, which works
 * perfectly right up until two of them are active at once — then the last
 * spread silently wins and the user's uploaded PDF, or the pages we just
 * fetched, vanish from the prompt with no error anywhere. This module makes
 * that impossible: contributions are COLLECTED, then composed.
 *
 * TWO THINGS ARE ARBITRATED HERE.
 *
 * 1. Ordering. Contributions are emitted in a fixed priority order (see
 *    SOURCE_PRIORITY) rather than in whatever order the route happens to build
 *    them, so the prompt a model sees is stable and reproducible.
 *
 * 2. Budget. Every contribution is paid for by ~28 upstream calls, so the
 *    ceiling is on the TOTAL, not per-feature. Each source already trims itself
 *    to its own local cap; those caps were each sized as if they were the only
 *    one present, so three of them together can be three times what any of them
 *    intended. CONTEXT_BUDGET_CHARS is the one real limit, split fair-share
 *    with the remainder going to the higher-priority sources.
 */

/** Total characters of extraContext allowed across ALL sources, per request. */
export const CONTEXT_BUDGET_CHARS = Number(process.env.CONTEXT_BUDGET_CHARS) || 24_000;

/**
 * Who keeps their characters when the budget is tight. Lower wins.
 *
 * The ordering principle: what the user explicitly put in front of us beats
 * what the server went and fetched on their behalf. `code` is first because it
 * is a short directive that shapes the entire answer and costs almost nothing;
 * `web` is last because it is the only source the user did not hand us
 * directly, and the one whose loss degrades the answer most gracefully.
 *
 * This list is the DOCUMENTED order and is deliberately stable: a source that
 * shares an existing slot is aliased below rather than appended, so adding one
 * never silently reshuffles the four positions above.
 */
export const SOURCE_PRIORITY = ['code', 'attachments', 'workspace', 'web'];

/**
 * Sources that occupy an EXISTING priority slot rather than a new one.
 *
 * `notes` sits in `code`'s slot because it is the same kind of thing: a short,
 * fixed-size directive about the SHAPE of the answer (~2kB of formatting
 * contract), not material. It can therefore never crowd the material out, and
 * it is the one contribution whose loss would make every other source useless
 * — a truncated notes directive turns a carefully budgeted PDF into an
 * unstructured summary, so it must outrank attachments, workspace and web.
 * `code` and `notes` are mutually exclusive on the wire (one `mode` per
 * request), so sharing a slot never actually arbitrates between them; the
 * stable sort keeps call order if they ever did meet.
 *
 * `history` (conversation memory) shares the slot for the same reason: it is
 * the FRAME the answer is written in — "here is the conversation so far" — not
 * material about this question. It also never actually competes for the shared
 * budget, because it is passed with a `reservedBudgets` entry (below); its
 * slot therefore only decides WHERE it appears: after the mode directive and
 * before the evidence.
 */
export const PRIORITY_ALIASES = Object.freeze({ notes: 'code', history: 'code' });

function priorityOf(source) {
  const i = SOURCE_PRIORITY.indexOf(PRIORITY_ALIASES[source] ?? source);
  return i === -1 ? SOURCE_PRIORITY.length : i;
}

/**
 * Headroom left to each section for its own framing — the "### Attached file 1
 * of 3" headers, fence markers and instruction lines a source wraps around the
 * text it was given a budget for. Without it a source handed the full budget
 * for its TEXT emits a block slightly over budget and gets truncated a second
 * time by assembleCouncilContext, cutting off the source's own, more
 * informative "[truncated: showing the first N chars]" marker.
 */
const SECTION_FRAMING_RESERVE = 1500;

/**
 * How many characters of TEXT each active source may build, decided BEFORE any
 * of them does the work. `assembleCouncilContext` is the backstop that enforces
 * the total; this is what stops a source from spending effort extracting text
 * that would only be thrown away, and — more importantly — what lets each
 * source apply its OWN truncation, with its own marker, rather than being
 * blindly cut mid-sentence here.
 *
 * Pass the sources that will actually contribute, e.g. `['attachments', 'web']`.
 * Sources whose context is a short fixed directive (code mode) do not need an
 * allowance and should be left out; the total check still covers them.
 *
 * @returns {Record<string, number>} source → character allowance
 */
export function allocateContextBudget(sources, { budgetChars = CONTEXT_BUDGET_CHARS } = {}) {
  const active = [...new Set((sources ?? []).filter(Boolean))];
  if (active.length === 0) return {};
  const share = Math.max(500, Math.floor(budgetChars / active.length) - SECTION_FRAMING_RESERVE);
  return Object.fromEntries(active.map((s) => [s, share]));
}

const TRUNCATION_MARKER = '\n\n[… truncated to fit the shared context budget]';

/**
 * @param {Array<{source: string, systemPrompt?: string, extraContext?: string}>} contributions
 *   Falsy entries are ignored, so a caller can pass `cond && {...}` inline.
 * @param {{budgetChars?: number, reservedBudgets?: Record<string, number>}} [options]
 *   `reservedBudgets` names sources that are paid for OUTSIDE the shared
 *   `budgetChars` pool and truncated against their own allowance instead.
 *   Exactly one source uses it today — `history` — and the reason is that it
 *   is the only contribution whose size grows with TIME rather than with what
 *   the user did this turn. In the shared pool a long conversation would
 *   slowly starve the attachment that IS the question, with no visible cause;
 *   and conversely one big PDF would erase the app's memory. Neither is
 *   acceptable, so the two are simply not made to compete.
 * @returns {{systemPrompt: string|undefined, extraContext: string|undefined, budget: object}}
 */
export function assembleCouncilContext(
  contributions,
  { budgetChars = CONTEXT_BUDGET_CHARS, reservedBudgets = {} } = {},
) {
  const active = (contributions ?? [])
    .filter((c) => c && (c.systemPrompt || c.extraContext))
    .map((c, i) => ({ ...c, i }))
    // Stable sort: equal priorities keep the order the caller built them in.
    .sort((a, b) => priorityOf(a.source) - priorityOf(b.source) || a.i - b.i);

  // --- system prompts ------------------------------------------------------
  // Every supplied systemPrompt is a directive about HOW to answer, and they
  // are additive rather than exclusive: "write code in Python" and "cite the
  // sources below" are both true at once. So they are concatenated in priority
  // order into one system message instead of one of them being dropped.
  // Returning undefined when there are none lets runCouncil apply its default.
  const prompts = active.map((c) => c.systemPrompt).filter(Boolean);
  const systemPrompt = prompts.length ? prompts.join('\n\n') : undefined;

  // --- extra context, under one shared budget ------------------------------
  const withContext = active.filter((c) => c.extraContext);
  const sections = [];

  if (withContext.length > 0) {
    // RESERVED sources (conversation history) are budgeted on their own and
    // are invisible to the arithmetic below — they neither take from the
    // shared pool nor shrink when the pool is crowded. See the option's doc
    // comment for why history in particular must work this way.
    const isReserved = (c) => Object.hasOwn(reservedBudgets, c.source);
    const shared = withContext.filter((c) => !isReserved(c));

    // Fair share first, so a single huge source can never starve a small one
    // out of the prompt entirely; then the leftover is offered to each source
    // in priority order until it runs out.
    const fairShare = shared.length ? Math.floor(budgetChars / shared.length) : 0;
    const sharedAllowances = shared.map((c) => Math.min(c.extraContext.length, fairShare));
    let leftover = budgetChars - sharedAllowances.reduce((a, b) => a + b, 0);
    for (let i = 0; i < shared.length && leftover > 0; i += 1) {
      const want = shared[i].extraContext.length - sharedAllowances[i];
      if (want <= 0) continue;
      const give = Math.min(want, leftover);
      sharedAllowances[i] += give;
      leftover -= give;
    }
    const allowanceFor = new Map();
    shared.forEach((c, i) => allowanceFor.set(c, sharedAllowances[i]));
    for (const c of withContext) {
      if (isReserved(c)) allowanceFor.set(c, Math.min(c.extraContext.length, reservedBudgets[c.source]));
    }
    const allowances = withContext.map((c) => allowanceFor.get(c));

    withContext.forEach((c, i) => {
      const full = c.extraContext;
      const allowance = allowances[i];
      const truncated = allowance < full.length;
      // A section squeezed below the marker's own length would be nothing but
      // marker, which is worse than saying plainly that it was dropped.
      let text;
      if (!truncated) {
        text = full;
      } else if (allowance <= TRUNCATION_MARKER.length) {
        text = `[${c.source} context omitted — no room left in the shared context budget]`;
      } else {
        text = full.slice(0, allowance - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
      }
      sections.push({
        source: c.source,
        ...(isReserved(c) ? { reserved: true, budgetChars: reservedBudgets[c.source] } : {}),
        chars: full.length,
        includedChars: truncated ? allowance : full.length,
        truncated,
        text,
      });
    });
  }

  const extraContext = sections.length ? sections.map((s) => s.text).join('\n\n') : undefined;

  return {
    systemPrompt,
    extraContext,
    budget: {
      budgetChars,
      totalChars: sections.reduce((a, s) => a + s.chars, 0),
      includedChars: sections.reduce((a, s) => a + s.includedChars, 0),
      truncated: sections.some((s) => s.truncated),
      sources: sections.map(({ text, ...rest }) => rest),
    },
  };
}

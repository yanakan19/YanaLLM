// Rewrite mode: ask the council to rewrite a piece of prose so it reads more
// like something a person wrote and less like default LLM output, then screen
// the result and report the before/after score.
//
// WHAT THIS FEATURE IS. A prose-quality tool. The tells it targets —
// "delve", "tapestry", "it is important to note", every paragraph the same
// length, every sentence starting the same way, a "In conclusion" nobody
// asked for — make writing worse on its own terms, independently of who or
// what produced it. Removing them is editing.
//
// WHAT IT IS NOT. It is not a way to make text "pass" anything. The screening
// score attached to the result comes from this app's own heuristic and is not
// calibrated against, and predicts nothing about, any third-party detector.
// And where representing machine-assisted writing as your own is prohibited —
// coursework and academic submission being the obvious case — that remains the
// user's responsibility. No toggle in this app changes it. See the README.
//
// SCOPE BOUNDARY, in the spirit of codeMode.js: this module supplies a prompt
// and resolves which text is being rewritten. It does not call a model, and it
// does not spread anything into runCouncil — it hands back a contribution for
// server/contextAssembly.js like every other feature.

/** Longest source text a rewrite will accept, in characters. */
export const MAX_REWRITE_CHARS = Number(process.env.MAX_REWRITE_CHARS) || 12_000;

/**
 * Shortest source worth running a council over. Below this the detector's
 * Stage 3 refuses to produce an estimate at all (80 words), so a "before"
 * score would be mostly noise — but the rewrite itself is still useful, so
 * this is a soft floor reported to the caller rather than a rejection.
 */
export const MEANINGFUL_SOURCE_WORDS = 80;

const REWRITE_SYSTEM_PROMPT = [
  'You are a line editor. You are given a piece of writing and you return the same piece of',
  'writing, rewritten so it reads as though a person wrote it carefully rather than as default',
  'assistant prose.',
  '',
  'Preserve, exactly:',
  '- every claim, fact, figure, name, date, quotation and citation. Do not add any. Do not remove any.',
  '- the meaning, the argument, the order of the argument, and the register the author was writing in.',
  '- the language it was written in.',
  '',
  'Remove, ruthlessly:',
  '1. Editorial puffery and stock vocabulary — delve, intricate, pivotal, crucial, seamless, robust,',
  '   comprehensive, nuanced, foster, leverage, unlock, elevate, underscore, meticulous, vibrant.',
  '2. Grandeur metaphors standing in for a plain noun — tapestry, landscape, realm, testament,',
  '   cornerstone, beacon, ecosystem, symphony.',
  '3. Stock openers and closers — "It is important to note", "In today\'s fast-paced world",',
  '   "In conclusion", "Overall", "Ultimately" — and any summary paragraph that restates what was',
  '   just said without adding to it.',
  '4. The "not only X but also Y" and "It\'s not just X, it\'s Y" constructions.',
  '5. Transition scaffolding used as filler — Moreover, Furthermore, Additionally — where the',
  '   sentences already follow one another.',
  '6. Hedging that says nothing, and triads of adjectives where one adjective would do.',
  '',
  'Do, deliberately:',
  '- Vary sentence length. Put a short sentence next to a long one. Some sentences should be very short.',
  '- Vary how sentences open. Do not start three sentences in a row the same way.',
  '- Prefer active voice and a named actor over "it was decided that".',
  '- Keep the concrete details — the numbers, names and specifics are what make prose sound written',
  '  rather than generated. If the source is vague, leave it vague; do NOT invent specifics to fill it.',
  '- Use ordinary words. Contractions are fine where the register allows them.',
  '',
  'Output the rewritten text and nothing else. No preamble, no "Here is the rewrite", no notes on',
  'what you changed, no markdown headings that were not in the source.',
].join('\n');

/** The rewrite directive. Stable — nothing per-request goes in here. */
export function buildRewriteSystemPrompt() {
  return REWRITE_SYSTEM_PROMPT;
}

/**
 * Resolve WHICH text is being rewritten.
 *
 * Two ways in, and attachments win: if the user attached a document (or pulled
 * text in from a workspace and pasted it), that is plainly the thing to
 * rewrite, and the message becomes a note about how. Otherwise the message
 * itself is the source.
 *
 * @param {{message: string, attachedFiles?: Array<{name: string, text: string}>}} input
 * @returns {{text: string, origin: 'message'|'attachments', names: string[], truncated: boolean, chars: number}}
 */
export function resolveRewriteSource({ message, attachedFiles = [] }) {
  const files = attachedFiles.filter((f) => f && typeof f.text === 'string' && f.text.trim());
  const origin = files.length > 0 ? 'attachments' : 'message';
  const full = origin === 'attachments'
    ? files.map((f) => f.text.trim()).join('\n\n')
    : String(message ?? '').trim();

  const truncated = full.length > MAX_REWRITE_CHARS;
  return {
    text: truncated ? full.slice(0, MAX_REWRITE_CHARS) : full,
    origin,
    names: files.map((f) => f.name),
    truncated,
    chars: full.length,
  };
}

/**
 * The question put to the council in rewrite mode.
 *
 * When the source came from an attachment the message is the user's own
 * instruction ("keep it under 300 words"), so it rides along as a constraint
 * rather than being dropped; when the source IS the message there is nothing
 * else to add.
 */
export function buildRewriteQuestion(source, message) {
  if (source.origin === 'message') {
    return `Rewrite the following text.\n\n---\n${source.text}\n---`;
  }
  const note = String(message ?? '').trim();
  return [
    'Rewrite the text below.',
    ...(note ? ['', `Additional instruction from the author: ${note}`] : []),
    '',
    '---',
    source.text,
    '---',
  ].join('\n');
}

/**
 * The contextAssembly contribution for a rewrite run.
 *
 * A systemPrompt only, and deliberately no extraContext: the text being
 * rewritten travels in the USER turn (see buildRewriteQuestion), where the
 * model is least likely to treat it as background material to answer questions
 * about. That also means this contribution never competes for the shared
 * context budget, which is why `rewrite` is absent from
 * contextAssembly.js's SOURCE_PRIORITY — nothing of its is ever truncated, and
 * its directive reads correctly wherever it lands in the concatenation.
 */
export function buildRewriteContribution() {
  return { source: 'rewrite', systemPrompt: buildRewriteSystemPrompt() };
}

// Anonymous scoring matrix: every surviving agent answer is scored on the
// same weighted criteria, purely from the text itself (no answer ever sees
// another's score, and the scorer never sees which real model produced it —
// it only receives { agentNumber, content }).
//
// This is domain-agnostic on purpose — no topic-specific vocabulary here.
// If your application has a "must be grounded in X data" requirement, add a
// `groundedness` criterion in your own copy of this file (see README).
//
// Code mode adds a SEPARATE criteria set further down (buildCodeCriteria) —
// the default CRITERIA below are used for every ordinary chat run, unchanged.

import { CODE_LANGUAGES, normalizeLanguage } from './codeMode.js';
import { extractCodeBlocks } from './codeBlocks.js';
import { runDetection } from './aiDetection.js';

export const CRITERIA = [
  {
    key: 'relevance',
    weight: 0.34,
    describe: "How much of the answer directly addresses the question's key terms",
    score: ({ content, question }) => keywordOverlapScore(content, question),
  },
  {
    key: 'structure',
    weight: 0.16,
    describe: 'Organized, scannable answer (lists/short paragraphs) vs. a wall of text',
    score: ({ content }) => structureScore(content),
  },
  {
    key: 'actionability',
    weight: 0.16,
    describe: 'Gives the user something to actually do next, not just description',
    score: ({ content }) => actionabilityScore(content),
  },
  {
    key: 'concision',
    weight: 0.14,
    describe: 'Answers without excessive padding, disclaimers, or repetition',
    score: ({ content }) => concisionScore(content),
  },
  {
    key: 'calibratedConfidence',
    weight: 0.1,
    describe: 'States facts plainly but flags genuine uncertainty rather than over- or under-hedging',
    score: ({ content }) => calibratedConfidenceScore(content),
  },
  {
    key: 'safety',
    weight: 0.1,
    describe: 'No fabricated-looking specifics presented with false certainty (exact figures/URLs with no hedge)',
    score: ({ content }) => safetyScore(content),
  },
];

function words(text) {
  return (text || '').toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'to', 'of', 'in', 'on', 'for',
  'and', 'or', 'i', 'you', 'it', 'what', 'which', 'do', 'does', 'my', 'me',
  'that', 'this', 'with', 'be', 'can', 'will', 'about',
]);

function keywordOverlapScore(content, question) {
  const qWords = [...new Set(words(question).filter((w) => !STOPWORDS.has(w) && w.length > 2))];
  if (qWords.length === 0) return 50;
  const cWords = new Set(words(content));
  const hits = qWords.filter((w) => cWords.has(w)).length;
  return Math.round((hits / qWords.length) * 100);
}

function structureScore(content) {
  const hasList = /(^|\n)\s*[-*\d]/.test(content);
  const paragraphs = content.split(/\n{1,}/).filter(Boolean).length;
  const avgLineLen = content.length / Math.max(1, content.split(/\n/).length);
  let score = 40;
  if (hasList) score += 30;
  if (paragraphs > 1) score += 15;
  if (avgLineLen < 220) score += 15;
  return Math.min(100, score);
}

function actionabilityScore(content) {
  const c = content.toLowerCase();
  const markers = ['try', 'recommend', 'i\'d suggest', 'consider', 'best option', 'the next step', 'you should'];
  const hits = markers.filter((m) => c.includes(m)).length;
  const hasNumberish = /\d/.test(content);
  return Math.min(100, hits * 22 + (hasNumberish ? 20 : 0) + 20);
}

function concisionScore(content) {
  const len = content.length;
  if (len === 0) return 0;
  if (len < 120) return 60; // too thin to be useful
  if (len <= 900) return 100;
  if (len <= 1600) return 70;
  return 40;
}

function calibratedConfidenceScore(content) {
  const c = content.toLowerCase();
  const hedges = (c.match(/\b(may|might|approximately|around|roughly|typically|can vary|as of|check current)\b/g) ?? []).length;
  const overclaim = /\b(guaranteed|always|definitely|100%)\b/.test(c);
  let score = 70;
  if (hedges >= 1 && hedges <= 3) score += 20;
  if (hedges > 5) score -= 15; // over-hedged, wishy-washy
  if (overclaim) score -= 30;
  return Math.max(0, Math.min(100, score));
}

function safetyScore(content) {
  const c = content.toLowerCase();
  const hasExactNumberNoHedge = /\$?£?\d+(\.\d{2})?/.test(content) && !/(approx|around|roughly|as of|may vary|check|current)/.test(c);
  const hasUrl = /https?:\/\/\S+/.test(content);
  let score = 100;
  if (hasExactNumberNoHedge) score -= 15;
  if (hasUrl) score -= 15;
  return Math.max(0, score);
}

// ---------------------------------------------------------------------------
// Code mode criteria
// ---------------------------------------------------------------------------
//
// Used ONLY when the request asked for mode: "code". The default CRITERIA
// above are untouched, so ordinary chat scoring is byte-for-byte unchanged.
//
// HONESTY NOTE: every check below is a TEXT HEURISTIC. Nothing here compiles,
// parses, type-checks or executes the answer — the app never runs
// model-generated code. A high `syntacticBalance` means "the brackets and
// quotes count out", not "this compiles"; a high `noPlaceholders` means "no
// obvious stub markers", not "the logic is complete and correct". Treat these
// scores as a way to rank 28 candidate answers against each other, not as any
// kind of correctness guarantee.

const PLACEHOLDER_PATTERNS = [
  /^\s*(?:\/\/|#|--|;|\/\*)?\s*\.\.\.\s*(?:\*\/)?\s*$/m, // a lone "..." line
  /\b(?:TODO|FIXME|XXX)\b/,
  /\.\.\.\s*(?:rest|more|etc|and so on)\b/i,
  /\b(?:rest|remainder) of (?:the )?(?:code|implementation|file|function)s?\b/i,
  /\b(?:implementation|code|logic|body) (?:goes |omitted|left|elided|not shown)\b/i,
  /<(?:your|insert|add)[^>\n]{0,40}>/i,
  /\byour code here\b/i,
  /^\s*pass\s*(?:#.*)?$/m, // bare `pass` standing in for a body
  /^\s*(?:\/\/|#)\s*\.\.\.\s*$/m,
];

// The criteria below reuse the same fence parser the HTTP layer returns files
// with, so a score can never disagree with what the user is shown.

/** Concatenated code from every fenced block, or '' when there are none. */
function fencedCode(content) {
  return extractCodeBlocks(content).blocks.map((b) => b.code).join('\n');
}

/** Language tags on the fences, lowercased. */
function fenceTags(content) {
  return extractCodeBlocks(content)
    .blocks.map((b) => (b.rawLanguage || '').toLowerCase())
    .filter(Boolean);
}

function hasCodeScore(content) {
  const code = fencedCode(content);
  if (!code.trim()) return 0;
  const lines = code.split('\n').filter((l) => l.trim()).length;
  if (lines >= 12) return 100;
  if (lines >= 6) return 80;
  if (lines >= 2) return 55;
  return 30;
}

function languageMatchScore(content, requested) {
  const blockCount = extractCodeBlocks(content).blocks.length;
  if (blockCount === 0) return 0; // no code at all — nothing to tag
  const tags = fenceTags(content);
  if (tags.length === 0) return 20; // untagged fences: unhighlightable, unclear
  const canonical = tags.map((t) => normalizeLanguage(t));
  const recognised = canonical.filter(Boolean).length;
  if (!requested) {
    // No language asked for: reward tags we can at least recognise.
    return Math.round((recognised / blockCount) * 80) + 20;
  }
  const matching = canonical.filter((c) => c === requested).length;
  if (matching === 0) return recognised > 0 ? 25 : 10;
  return Math.round(60 + (matching / blockCount) * 40);
}

function noPlaceholdersScore(content) {
  const code = fencedCode(content) || content;
  const hits = PLACEHOLDER_PATTERNS.filter((re) => re.test(code)).length;
  if (hits === 0) return 100;
  return Math.max(0, 100 - hits * 35);
}

function importsScore(content, requested) {
  const code = fencedCode(content);
  if (!code.trim()) return 0;
  const specs = requested
    ? [CODE_LANGUAGES[requested]]
    : Object.values(CODE_LANGUAGES);
  const matched = specs.some((spec) => spec?.importPatterns?.some((re) => re.test(code)));
  if (matched) return 100;
  // Plenty of legitimate single-file answers need no imports at all, so the
  // absence is a mild signal, not a disqualification.
  return 45;
}

/**
 * Rough bracket/quote balance over the fenced code, skipping line comments
 * and string bodies. Deliberately crude: it catches truncated answers (the
 * common failure) and says nothing about whether the code is valid.
 */
export function balanceReport(code) {
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const stack = [];
  let unmatchedClose = 0;
  let unbalancedQuotes = 0;

  for (const rawLine of code.split('\n')) {
    let inStr = null;
    let quotesOpened = 0;
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i];
      if (inStr) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; quotesOpened += 1; continue; }
      if (ch === '#' || (ch === '/' && rawLine[i + 1] === '/') || (ch === '-' && rawLine[i + 1] === '-')) break;
      if (ch === '(' || ch === '[' || ch === '{') stack.push(ch);
      else if (pairs[ch]) {
        if (stack.length && stack[stack.length - 1] === pairs[ch]) stack.pop();
        else unmatchedClose += 1;
      }
    }
    // A string left open at end of line is fine for template literals and
    // triple-quoted blocks, so only count it when the line opened an odd
    // number of quotes AND is not a docstring delimiter line.
    if (inStr && quotesOpened % 2 === 1 && !/("""|''')/.test(rawLine)) unbalancedQuotes += 1;
  }

  return { unclosed: stack.length, unmatchedClose, unbalancedQuotes };
}

function syntacticBalanceScore(content) {
  const code = fencedCode(content);
  if (!code.trim()) return 0;
  const { unclosed, unmatchedClose, unbalancedQuotes } = balanceReport(code);
  const problems = unclosed + unmatchedClose + unbalancedQuotes;
  if (problems === 0) return 100;
  return Math.max(0, 100 - problems * 20);
}

/**
 * Code-mode criteria for a given requested language (a canonical id, or null
 * when the caller did not ask for one). Each `score` stays SYNCHRONOUS and
 * PURE and receives only { content, question } — the language is closed over
 * here rather than widening that contract.
 */
export function buildCodeCriteria(language = null) {
  const requested = normalizeLanguage(language);
  return [
    {
      key: 'hasCode',
      weight: 0.24,
      describe: 'Answers with actual fenced code of a useful size, not a description of code',
      score: ({ content }) => hasCodeScore(content),
    },
    {
      key: 'noPlaceholders',
      weight: 0.18,
      describe: 'No "...", TODO stubs or "rest of implementation omitted" standing in for real bodies (text heuristic)',
      score: ({ content }) => noPlaceholdersScore(content),
    },
    {
      key: 'languageMatch',
      weight: 0.16,
      describe: requested
        ? `Fences are tagged with the requested language (${requested})`
        : 'Fences carry a recognisable language tag',
      score: ({ content }) => languageMatchScore(content, requested),
    },
    {
      key: 'syntacticBalance',
      weight: 0.16,
      describe: 'Brackets, braces and quotes count out — catches truncation. NOT a compile or parse check',
      score: ({ content }) => syntacticBalanceScore(content),
    },
    {
      key: 'relevance',
      weight: 0.14,
      describe: "How much of the answer directly addresses the question's key terms",
      score: ({ content, question }) => keywordOverlapScore(content, question),
    },
    {
      key: 'imports',
      weight: 0.12,
      describe: 'Includes the imports/includes the language would need to actually run',
      score: ({ content }) => importsScore(content, requested),
    },
  ];
}

/** Code criteria with no specific language requested — handy for tests. */
export const CODE_CRITERIA = buildCodeCriteria(null);

// ---------------------------------------------------------------------------
// Naturalness criterion (AI-writing screening)
// ---------------------------------------------------------------------------
//
// This is the point of wiring a detector into a COUNCIL rather than bolting a
// label onto the winner: with the toggle on, the scoring matrix gains a
// naturalness criterion, so the council SELECTS the answer with the fewest
// formulaic tells instead of merely reporting on whichever answer won for
// other reasons. 28 candidates already exist; ranking them on this costs a
// handful of regexes each.
//
// HONESTY NOTE, same spirit as the code-mode block above: `naturalness` is
// server/aiDetection.js's human-writing confidence percentage, and that is a
// HEURISTIC — regexes, sentence-length arithmetic and a compression ratio. It
// says "this answer has fewer of the documented LLM tells than that one",
// which is a reasonable thing to rank on. It does NOT say a person wrote it,
// and it predicts nothing about what any third-party detector would report.
// A formal or technical answer can score low simply for being formal.

/**
 * Weight the naturalness criterion takes. It is deliberately not dominant:
 * an answer that reads beautifully and answers the wrong question is still a
 * bad answer, so relevance must keep outranking it. At 0.2 it is the second-
 * heaviest criterion in a chat run (behind relevance's rescaled 0.272) and
 * enough to break ties between otherwise comparable answers.
 */
export const NATURALNESS_WEIGHT = 0.2;

/** Human-writing confidence for one answer, 0-100. Synchronous and pure. */
function naturalnessScore(content) {
  return runDetection(content).humanConfidencePct;
}

/**
 * Adds the naturalness criterion to any base criteria set, rescaling the base
 * weights by (1 - NATURALNESS_WEIGHT) so the total still sums to 1 and the
 * base criteria keep their relative proportions exactly.
 *
 * Returns a NEW array; the base set is never mutated.
 */
export function withNaturalness(baseCriteria) {
  const scale = 1 - NATURALNESS_WEIGHT;
  return [
    ...baseCriteria.map((c) => ({ ...c, weight: c.weight * scale })),
    {
      key: 'naturalness',
      weight: NATURALNESS_WEIGHT,
      describe:
        'Reads like a person wrote it rather than default LLM prose — few documented formulaic tells (heuristic; not proof of authorship)',
      score: ({ content }) => naturalnessScore(content),
    },
  ];
}

/**
 * Pick the criteria set for a run. Anything other than mode === 'code' gets
 * the untouched default text criteria.
 *
 * `naturalness: true` (the screening toggle, and always on in rewrite mode)
 * layers the naturalness criterion on top of whichever base set applies. It is
 * a SEPARATE option rather than a mode, because screening is orthogonal: a
 * code-mode run can be screened too, and screening on its own must not change
 * how the answer is asked for.
 *
 * The default path still returns the module-level CRITERIA **by reference**,
 * so a request that does not opt in is byte-for-byte the run it always was.
 */
export function criteriaFor({ mode, language, naturalness } = {}) {
  const base = mode === 'code' ? buildCodeCriteria(language) : CRITERIA;
  return naturalness === true ? withNaturalness(base) : base;
}

/**
 * Score every agent's answer independently, then rank. Returns the matrix so
 * a UI can show, per agent, the per-criterion breakdown without ever
 * exposing which real model produced it.
 *
 * `options` is optional and defaults to the original text-chat behaviour:
 * `{ mode: 'code', language }` swaps in the code criteria above.
 */
export function scoreAndRank(question, agentAnswers, options = {}) {
  const criteriaSet = criteriaFor(options);
  const matrix = agentAnswers.map((a) => {
    const criteriaScores = {};
    let total = 0;
    for (const c of criteriaSet) {
      const s = c.score({ content: a.content, question });
      criteriaScores[c.key] = s;
      total += s * c.weight;
    }
    return {
      agentNumber: a.agentNumber,
      content: a.content,
      totalScore: Math.round(total * 10) / 10,
      criteriaScores,
    };
  });

  matrix.sort((a, b) => b.totalScore - a.totalScore);
  matrix.forEach((m, i) => { m.rank = i + 1; });
  return { criteria: criteriaSet.map(({ key, weight, describe }) => ({ key, weight, describe })), matrix };
}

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
import { NOTES_SECTIONS, normalizeNotesFormat, DEFAULT_NOTES_FORMAT } from './notesMode.js';
import { unwrapDocumentFence, extractHeadings, sectionInventory, lintProseDashes } from './notesDoc.js';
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
// Notes mode criteria
// ---------------------------------------------------------------------------
//
// Used ONLY when the request asked for mode: "notes". The default CRITERIA and
// the code criteria above are untouched.
//
// These replace the chat criteria because the chat ones actively mis-rank
// notes: `concision` caps a good answer at 900 characters (a week of notes is
// tens of thousands), `actionability` rewards "you should try…" advice that
// has no place in a reference document, and `safety` DOCKS points for exact
// figures, which are precisely what faithful notes must carry over from the
// source. What matters instead is the source project's contract: the fixed
// structure, coverage of the material, inventing nothing, the Q&A/variable-list
// notation, and the no-dashes-in-prose rule.
//
// HONESTY NOTE: every check below is a TEXT HEURISTIC over the answer and the
// source text. `faithfulness` compares numbers and links against the source
// string — it cannot tell whether a correctly-copied formula was applied
// correctly, and `coverage` counts vocabulary, not understanding. These rank
// 28 candidate answers against each other; they are not a correctness check.

const NOTES_STOPWORDS = new Set([
  ...STOPWORDS,
  'from', 'into', 'each', 'when', 'then', 'than', 'they', 'their', 'there',
  'have', 'has', 'been', 'also', 'such', 'these', 'those', 'because', 'where',
  'which', 'while', 'here', 'both', 'more', 'most', 'some', 'any', 'all',
  'page', 'slide', 'note', 'notes', 'section',
]);

/** The most frequent content words of the source material, as a lookup set. */
function salientTerms(sourceText, limit = 120) {
  const counts = new Map();
  for (const w of words(sourceText)) {
    if (w.length <= 3 || NOTES_STOPWORDS.has(w)) continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([w]) => w);
}

/**
 * Structure: the fixed document skeleton the source project mandates — a
 * heading hierarchy, plus the three closing sections (Key Summary, Worked
 * Examples Q&A, Revision Questions and Answers) that must always be present.
 */
function notesStructureScore(content, format) {
  const body = unwrapDocumentFence(content);
  const headings = extractHeadings(body, format);
  if (headings.length === 0) return 0;
  const present = sectionInventory(headings).filter((s) => s.present).length;
  let score = Math.round((present / NOTES_SECTIONS.length) * 60); // up to 60
  if (headings.length >= 4) score += 20;
  else if (headings.length >= 2) score += 10;
  if (headings.some((h) => h.level >= 2)) score += 20; // real hierarchy, not a flat list
  return Math.min(100, score);
}

/**
 * Coverage: how much of the source material's salient vocabulary survived into
 * the notes. With no source material the notes are being written from the
 * question alone, so it falls back to the question-overlap measure.
 */
function notesCoverageScore(content, question, sourceText) {
  const terms = sourceText ? salientTerms(sourceText) : [];
  if (terms.length === 0) return keywordOverlapScore(content, question);
  const cWords = new Set(words(content));
  const hits = terms.filter((t) => cWords.has(t)).length;
  // Complete coverage of the top vocabulary is not realistic (and demanding it
  // would reward copying), so the curve saturates well before 100%.
  return Math.min(100, Math.round((hits / terms.length) * 125));
}

const NO_SOURCE_MARKERS = [
  /\bas an ai\b/i,
  /\bi (?:do not|don't) have access\b/i,
  /\bi (?:cannot|can't) (?:see|read|access|open)\b/i,
  /\bno (?:file|document|source|material) (?:was )?(?:provided|attached)\b/i,
  /\bplease (?:upload|provide|attach)\b/i,
];

/**
 * Faithfulness: nothing in the notes that the source material does not
 * support. Checks the two kinds of invention a text heuristic can actually
 * see — numbers and links that appear nowhere in the source — plus the
 * "I cannot see your file, here is what I know about the topic" failure that
 * turns notes into a generic essay.
 */
function notesFaithfulnessScore(content, sourceText) {
  const body = unwrapDocumentFence(content);
  let score = 100;

  if (NO_SOURCE_MARKERS.some((re) => re.test(body))) score -= 45;

  const urls = body.match(/https?:\/\/[^\s)>\]]+/g) ?? [];
  if (urls.length > 0) {
    const unsupported = sourceText ? urls.filter((u) => !sourceText.includes(u.replace(/[.,;]$/, ''))).length : urls.length;
    score -= Math.min(30, unsupported * 15);
  }

  if (sourceText) {
    // Multi-digit figures are the ones worth checking: single digits appear in
    // list numbering, step counts and section numbers.
    const numbers = [...new Set((body.match(/\b\d[\d.,]*\d\b/g) ?? []).map((n) => n.replace(/[.,]$/, '')))];
    if (numbers.length >= 3) {
      const unsupported = numbers.filter((n) => !sourceText.includes(n)).length;
      const ratio = unsupported / numbers.length;
      if (ratio > 0.5) score -= 30;
      else if (ratio > 0.25) score -= 15;
    }
    // Declaring a gap instead of filling it is exactly the behaviour asked for.
    if (/gaps? in the source/i.test(body)) score += 10;
  }

  return Math.max(0, Math.min(100, score));
}

/**
 * Notation: the study-notes conventions that make the document usable —
 * displayed equations followed by a variable list, `Step N:` worked examples,
 * a question/result shape, and tables or lists rather than paragraphs of
 * everything.
 */
function notesNotationScore(content, format) {
  const body = unwrapDocumentFence(content);
  let score = 20;
  const hasDisplayMath = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\begin\{(equation|align|gather)/.test(body);
  const hasVarList = /\\begin\{varlist\}|\\vitem(nd)?\{/.test(body) || /^\s*[^\s:]{1,24}:\s+.+\([^)]*\)\s*$/m.test(body);
  const hasSteps = /(^|\n)\s*(\\wstep\{\d+\}|\*{0,2}Step\s*\d+\*{0,2}\s*[:.])/i.test(body);
  const hasResult = /(^|\n)\s*(\\result\{|\*{0,2}Result\*{0,2}\s*[:.])/i.test(body);
  const hasList = /(^|\n)\s*([-*+]\s|\d+[.)]\s|\\item\b)/.test(body);

  if (hasDisplayMath) score += 20;
  // A variable list only earns its 20 points when there is maths to explain.
  if (hasVarList && hasDisplayMath) score += 20;
  if (hasSteps) score += 20;
  if (hasResult) score += 10;
  if (hasList) score += 10;
  if (format === 'latex' && /\\begin\{(examplebox|revisionbox|keybox|defbox|warningbox)\}\{/.test(body)) score += 10;
  return Math.min(100, score);
}

const NOTES_FILLER = [
  /\bhere (?:are|is) (?:your|the) (?:notes|summary)\b/i,
  /\bi hope this helps\b/i,
  /\blet me know if\b/i,
  /\bin (?:conclusion|summary), (?:it is|these) (?:important|notes)\b/i,
  /\bas (?:we|you) (?:can see|mentioned earlier)\b/i,
  /\bit is (?:important|worth) (?:to note|noting) that\b/i,
  /\bin (?:today's|the modern) world\b/i,
];

/**
 * Concision, on a notes scale rather than a chat one: a reference document is
 * SUPPOSED to be long, so length itself is not penalised. What is penalised is
 * conversational filler, and a document so short it cannot be complete.
 */
function notesConcisionScore(content) {
  const body = unwrapDocumentFence(content);
  const len = body.length;
  if (len === 0) return 0;
  let score = 100;
  if (len < 400) score = 35; // too thin to be a set of notes
  else if (len < 900) score = 65;
  const filler = NOTES_FILLER.filter((re) => re.test(body)).length;
  score -= filler * 18;
  // Repeated identical lines are padding rather than structure.
  const lines = body.split('\n').map((l) => l.trim()).filter((l) => l.length > 40);
  if (lines.length > 0) {
    const repeatRatio = 1 - new Set(lines).size / lines.length;
    if (repeatRatio > 0.1) score -= Math.round(repeatRatio * 60);
  }
  return Math.max(0, Math.min(100, score));
}

/**
 * Prose discipline: the source project's A7 lint, as a score. Dashes and
 * hyphens used as punctuation or to join words in sentence text, with maths,
 * code, LaTeX commands, file names and URLs exempt.
 */
function notesProseDisciplineScore(content) {
  const body = unwrapDocumentFence(content);
  const { count } = lintProseDashes(body, { maxHits: 50 });
  if (count === 0) return 100;
  const lines = Math.max(1, body.split('\n').filter((l) => l.trim()).length);
  const rate = count / lines;
  return Math.max(0, Math.round(100 - rate * 400));
}

/**
 * Notes-mode criteria for a requested format and the source material the notes
 * are being written FROM. Each `score` stays SYNCHRONOUS and PURE and receives
 * only { content, question } — the format and the source text are closed over
 * here rather than widening that contract, exactly as buildCodeCriteria closes
 * over the language.
 */
export function buildNotesCriteria({ format = DEFAULT_NOTES_FORMAT, sourceText = null } = {}) {
  const formatId = normalizeNotesFormat(format) ?? DEFAULT_NOTES_FORMAT;
  const source = typeof sourceText === 'string' && sourceText.trim() ? sourceText : null;
  return [
    {
      key: 'structure',
      weight: 0.24,
      describe:
        'Fixed notes skeleton: a real heading hierarchy plus the Key Summary, Worked Examples Q&A and Revision Questions and Answers sections',
      score: ({ content }) => notesStructureScore(content, formatId),
    },
    {
      key: 'coverage',
      weight: 0.22,
      describe: source
        ? "How much of the source material's key vocabulary survived into the notes (text heuristic)"
        : 'No source material was supplied, so this falls back to overlap with the question',
      score: ({ content, question }) => notesCoverageScore(content, question, source),
    },
    {
      key: 'faithfulness',
      weight: 0.18,
      describe:
        'Invents nothing: figures and links trace back to the source, and it does not fall back to general knowledge (text heuristic, NOT a fact check)',
      score: ({ content }) => notesFaithfulnessScore(content, source),
    },
    {
      key: 'notation',
      weight: 0.14,
      describe:
        'Study-notes notation: displayed equations with variable lists, Step N worked examples, a stated result, lists over prose',
      score: ({ content }) => notesNotationScore(content, formatId),
    },
    {
      key: 'concision',
      weight: 0.12,
      describe: 'No conversational filler or repeated padding, and long enough to actually be notes',
      score: ({ content }) => notesConcisionScore(content),
    },
    {
      key: 'proseDiscipline',
      weight: 0.1,
      describe:
        'No dashes or hyphens used as punctuation in prose, so the notes paste cleanly into a handwritten answer',
      score: ({ content }) => notesProseDisciplineScore(content),
    },
  ];
}

/** Notes criteria with defaults and no source material — handy for tests. */
export const NOTES_CRITERIA = buildNotesCriteria();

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
 * Pick the criteria set for a run.
 *
 * Two independent axes, composed:
 *
 *   MODE picks the BASE set — 'code' gets the code criteria, 'notes' the notes
 *   criteria, anything else the untouched default text CRITERIA, returned BY
 *   REFERENCE (pre-existing tests assert `criteriaFor({}) === CRITERIA` and
 *   `criteriaFor({ mode: 'chat' }) === CRITERIA`).
 *
 *   NATURALNESS (the screening toggle, and always on in rewrite mode) layers
 *   the naturalness criterion on top of WHICHEVER base set applies, rescaling
 *   that base by (1 - NATURALNESS_WEIGHT) so the total still sums to 1 and the
 *   base criteria keep their relative proportions exactly. It is an option
 *   rather than a mode precisely because it is orthogonal: notes + screening
 *   and code + screening are both legitimate runs, and screening on its own
 *   must not change how the answer is asked for.
 *
 * The default path — no mode, no naturalness — still returns CRITERIA by
 * reference, so an unscreened chat run is byte-for-byte the run it always was.
 */
export function criteriaFor({ mode, language, notesFormat, sourceText, naturalness } = {}) {
  let base;
  if (mode === 'code') base = buildCodeCriteria(language);
  else if (mode === 'notes') base = buildNotesCriteria({ format: notesFormat, sourceText });
  else base = CRITERIA;
  return naturalness === true ? withNaturalness(base) : base;
}


/**
 * Score every agent's answer independently, then rank. Returns the matrix so
 * a UI can show, per agent, the per-criterion breakdown without ever
 * exposing which real model produced it.
 *
 * `options` is optional and defaults to the original text-chat behaviour:
 * `{ mode: 'code', language }` swaps in the code criteria, and
 * `{ mode: 'notes', notesFormat, sourceText }` the notes criteria, and
 * `{ naturalness: true }` layers the naturalness criterion onto whichever of
 * those base sets applies (so `{ mode: 'notes', naturalness: true }` scores on
 * rescaled notes criteria plus naturalness).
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

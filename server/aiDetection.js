// AI-writing screening — a JavaScript port of YanaAIDetection
// (github.com/yanakan19/YanaAIDetection), a three-stage, offline,
// zero-token-cost pipeline that reports one human-writing confidence
// percentage with a named risk band.
//
// ─────────────────────────────────────────────────────────────────────────
// WHAT THIS IS NOT
//
// A HEURISTIC, NOT AN AUTHORITY. Every number below comes out of regexes,
// sentence-length arithmetic and a zlib compression ratio. Nothing here was
// trained on anything, nothing here has a validated false-positive rate, and
// the classes of writing it misfires on are well documented for AI-detection
// tools in general: non-native English, formal/academic register, technical
// and legal prose, heavily-templated documents, and any sample under a few
// hundred words. Those all look "uniform and formulaic" to statistics like
// these whether a person or a model wrote them.
//
// A score from this module also predicts NOTHING about what any third-party
// detector (Turnitin, GPTZero, Originality, anything else) would say about
// the same text. It is not calibrated against them, it shares no signals with
// them, and a high score here is not evidence of anything a third party will
// agree with. Do not present it as one.
//
// Treat the output as "here are the specific formulaic tells in this draft,
// go look at them" — which is why every stage names the exact word, phrase,
// pattern or statistic that fired, and why the UI surfaces those rather than
// the percentage alone.
// ─────────────────────────────────────────────────────────────────────────
//
// PORT FIDELITY. Stages 1-3, their word lists, regexes, thresholds, weights
// and band table are transcribed from the Python source one-for-one. Two
// deliberate differences, both recorded in the README:
//
//   1. Python's `round()` is round-half-to-even; JavaScript's `Math.round()`
//      is round-half-up. `pyRound` below reproduces Python's behaviour so the
//      two implementations agree on the exact integer, not merely
//      approximately (tests/aiDetection.test.js pins golden values taken from
//      a run of the Python original).
//   2. Stage 3's `_try_installed_analyze()` shim — which prefers a sibling
//      `tools/ai-detector` Python package when one is checked out alongside
//      the source repo — has no meaning here and is dropped. The source's own
//      vendored fallback (the branch that runs whenever that package is
//      absent, i.e. in every standalone install) is what is ported, and
//      `source` is reported as 'vendored' accordingly.

import { deflateSync } from 'node:zlib';

/** Python's round(): half-to-even, unlike JS's half-up Math.round. */
export function pyRound(value, digits = 0) {
  const factor = 10 ** digits;
  const scaled = value * factor;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  let rounded;
  if (diff > 0.5) rounded = floor + 1;
  else if (diff < 0.5) rounded = floor;
  else rounded = floor % 2 === 0 ? floor : floor + 1; // exact .5 → nearest even
  return digits === 0 ? rounded : rounded / factor;
}

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x, 0, 1);

function mean(xs) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Population standard deviation — Python's statistics.pstdev. */
function pstdev(xs) {
  if (xs.length === 0) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) return count;
    count += 1;
    from = i + needle.length;
  }
}

function matchCount(text, regex) {
  return (text.match(regex) ?? []).length;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ===========================================================================
// Stage 1 — Wikipedia "Signs of AI writing" lexicon/pattern filter
// ===========================================================================
//
// Pure regex, runs first: it needs no statistics and every hit is an exact,
// citable word/phrase/pattern from the community-maintained Wikipedia essay
// "Wikipedia:Signs of AI writing". A hit is a prompt to reread that sentence,
// never proof of anything — the essay is a pattern catalogue, not a detector,
// and plenty of good writing legitimately uses every word on this list.

const OVERUSED_WORDS = [
  'delve', 'delves', 'delving', 'intricate', 'intricacies', 'pivotal', 'underscore',
  'underscores', 'underscoring', 'crucial', 'boast', 'boasts', 'foster', 'fosters',
  'enhance', 'enhances', 'elevate', 'elevates', 'unlock', 'unlocks', 'garner', 'garners',
  'bolstered', 'meticulous', 'meticulously', 'nuanced', 'comprehensive', 'seamless',
  'seamlessly', 'vibrant', 'enduring', 'interplay', 'emphasizing', 'notably',
];

const GRANDEUR_NOUNS = [
  'tapestry', 'landscape', 'realm', 'mosaic', 'ecosystem', 'symphony', 'labyrinth',
  'beacon', 'cornerstone', 'bedrock', 'testament', 'cacophony', 'kaleidoscope', 'odyssey',
];

const STOCK_PHRASES = [
  'it is important to note', "it's important to note", "in today's fast-paced world",
  "in today's ever-evolving", 'stands as a testament to', 'serves as a testament to',
  'plays a vital role in', 'plays a pivotal role in', 'navigate the complexities of',
  'cutting-edge', 'at the end of the day', "in today's digital age",
];

const SELF_PRAISE_ADJECTIVES = ['fascinating', 'captivating', 'remarkable', 'majestic', 'game-changing'];

// Flagged on DENSITY only, never a single occurrence — every writer uses these.
const TRANSITION_WORDS = ['moreover', 'furthermore', 'in summary', 'in conclusion', 'overall'];

const RHETORICAL_PATTERNS = {
  not_only_but_also: /\bnot only\b[\s\S]{0,80}?\bbut also\b/gis,
  not_just_its: /\bit'?s not just\b[\s\S]{0,60}?,?\s*it'?s\b/gis,
  editorializing_gerund:
    /\b(highlighting|underscoring|showcasing|illustrating|demonstrating)\b\s*[a-z ]{0,40}[.,]?\s*$/gim,
  false_range: /\branging from\b[\s\S]{0,60}?\bto\b/gis,
};

const STAGE1_WEIGHTS = {
  overused_vocabulary: 6,
  grandeur_noun: 10,
  stock_phrase: 12,
  self_praise_adjective: 10,
  rhetorical_pattern: 14,
  transition_padding: 8,
};

function contextAround(text, start, end, radius = 30) {
  const lo = Math.max(0, start - radius);
  const hi = Math.min(text.length, end + radius);
  const snippet = text.slice(lo, hi).replace(/\n/g, ' ').trim();
  return lo > 0 || hi < text.length ? `...${snippet}...` : snippet;
}

function findWordHits(text, wordList, category) {
  const hits = [];
  for (const w of wordList) {
    const re = new RegExp(`\\b${escapeRegex(w)}\\b`, 'gi');
    const matches = [...text.matchAll(re)];
    if (matches.length > 0) {
      hits.push({
        category,
        marker: w,
        count: matches.length,
        contexts: matches.slice(0, 3).map((m) => contextAround(text, m.index, m.index + m[0].length)),
      });
    }
  }
  return hits;
}

function findPhraseHits(text, phrases, category) {
  const hits = [];
  const lower = text.toLowerCase();
  for (const p of phrases) {
    const needle = p.toLowerCase();
    const count = countOccurrences(lower, needle);
    if (count > 0) {
      const idx = lower.indexOf(needle);
      hits.push({ category, marker: p, count, contexts: [contextAround(text, idx, idx + p.length)] });
    }
  }
  return hits;
}

function findPatternHits(text) {
  const hits = [];
  for (const [name, re] of Object.entries(RHETORICAL_PATTERNS)) {
    const matches = [...text.matchAll(new RegExp(re.source, re.flags))];
    if (matches.length > 0) {
      hits.push({
        category: 'rhetorical_pattern',
        marker: name,
        count: matches.length,
        contexts: matches.slice(0, 3).map((m) => contextAround(text, m.index, m.index + m[0].length, 15)),
      });
    }
  }
  return hits;
}

function transitionDensityHit(text, wordCount) {
  const lower = text.toLowerCase();
  const total = TRANSITION_WORDS.reduce((sum, t) => sum + countOccurrences(lower, t), 0);
  // Denser than ~1 per 150 words. A couple of "moreover"s in a long document
  // is ordinary writing, not a tell.
  if (wordCount > 0 && total / wordCount > 1 / 150) {
    return {
      category: 'transition_padding',
      marker: 'high transition-word density',
      count: total,
      contexts: [`${total} transition words across ${wordCount} words`],
    };
  }
  return null;
}

export function stage1Lexicon(input) {
  const text = input || '';
  const wordCount = matchCount(text, /[A-Za-z][A-Za-z'\-]*/g);

  const hits = [
    ...findWordHits(text, OVERUSED_WORDS, 'overused_vocabulary'),
    ...findWordHits(text, GRANDEUR_NOUNS, 'grandeur_noun'),
    ...findPhraseHits(text, STOCK_PHRASES, 'stock_phrase'),
    ...findWordHits(text, SELF_PRAISE_ADJECTIVES, 'self_praise_adjective'),
    ...findPatternHits(text),
  ];
  const td = transitionDensityHit(text, wordCount);
  if (td) hits.push(td);

  const emDashCount = countOccurrences(text, '—') + countOccurrences(text, '--');
  const emDashPer100 = wordCount ? (emDashCount / wordCount) * 100 : 0;

  // Each distinct marker contributes by category severity, capped at 3× its
  // weight so one repeated word cannot alone saturate the score.
  let raw = 0;
  for (const h of hits) {
    const w = STAGE1_WEIGHTS[h.category] ?? 8;
    raw += Math.min(w * h.count, w * 3);
  }
  raw += Math.min(emDashPer100 * 8, 24);
  const score = clamp(pyRound(raw), 0, 100);

  let summary;
  if (hits.length === 0 && emDashPer100 < 1.0) {
    summary = 'No Wikipedia-documented AI-writing markers found.';
  } else {
    const top = [...hits].sort((a, b) => b.count - a.count).slice(0, 3);
    const parts = top.map((h) => `${h.marker} (x${h.count})`);
    if (emDashPer100 >= 1.0) parts.push(`em dash density ${emDashPer100.toFixed(1)}/100 words`);
    summary = `Flagged: ${parts.join(', ')}`;
  }

  return {
    hits,
    emDashCount,
    emDashPer100Words: pyRound(emDashPer100, 2),
    wordCount,
    score,
    summary,
    hasHits: hits.length > 0 || emDashPer100 >= 1.0,
  };
}

// ===========================================================================
// Stage 2 — deterministic stylistic self-check
// ===========================================================================
//
// Measures the SHAPE of the prose rather than its exact words: sentence-length
// variance (burstiness), opening-word variety, concrete-detail density, and
// filler/hedge phrases. The source repo made this deterministic on purpose —
// the rule it replaced asked a model to eyeball the same five qualities, which
// gave a different answer every run.

const FILLER_PHRASES = [
  'i am passionate about', 'i am eager to', 'i thrive in', 'fast-paced environment',
  'hit the ground running', 'leverage my skills', 'dynamic team', 'results-driven',
  'i am confident that', 'at the end of the day', 'when it comes to', 'needless to say',
  "in today's world", 'it goes without saying', 'i believe that i', 'i feel that i',
  'i think that i',
];

const HEDGE_OPENERS = ['i believe', 'i feel', 'i think', 'in my opinion', 'it could be argued'];

const BAND_WEIGHT = { low: 0, medium: 12, high: 24 };

function splitSentences(text) {
  return text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

function wordsOf(s) {
  return s.match(/[A-Za-z][A-Za-z'\-]*/g) ?? [];
}

function burstinessOf(sentences) {
  const lengths = sentences.map(wordsOf).filter((w) => w.length > 0).map((w) => w.length);
  if (lengths.length < 3) return [0.0, 'low'];
  const m = mean(lengths);
  const b = m ? pstdev(lengths) / m : 0;
  // Human prose bursts — short punchy sentences among long ones. Below ~0.25
  // reads as suspiciously uniform.
  const band = b < 0.25 ? 'high' : b < 0.4 ? 'medium' : 'low';
  return [pyRound(b, 3), band];
}

function openingVariety(sentences) {
  const openers = [];
  for (const s of sentences) {
    const w = wordsOf(s);
    if (w.length) openers.push(w.slice(0, 2).join(' ').toLowerCase());
  }
  if (openers.length < 3) return [1.0, 'low'];
  const ratio = new Set(openers).size / openers.length;
  const band = ratio < 0.5 ? 'high' : ratio < 0.75 ? 'medium' : 'low';
  return [pyRound(ratio, 3), band];
}

/**
 * Concrete-detail density: numbers, quoted terms and non-sentence-initial
 * capitalised words (a crude proxy for named entities) per sentence. Vague,
 * unanchored prose — a claim with no named tool, figure, date or person
 * attached — is the classic tell this looks for.
 */
function specificity(text, sentences) {
  const numbers = matchCount(text, /\b\d+([.,]\d+)?%?\b/g);
  const quoted = matchCount(text, /"[^"]{2,40}"|'[^']{2,40}'/g);
  let properNouns = 0;
  for (const s of sentences) {
    const w = wordsOf(s);
    properNouns += w.slice(1).filter((tok) => /^[A-Z]/.test(tok)).length;
  }
  if (sentences.length === 0) return [0.0, 'high'];
  const density = (numbers + quoted + properNouns) / sentences.length;
  const band = density < 0.5 ? 'high' : density < 1.2 ? 'medium' : 'low';
  return [pyRound(density, 2), band];
}

function fillerHitsOf(text) {
  const lower = text.toLowerCase();
  return [
    ...FILLER_PHRASES.filter((p) => lower.includes(p)),
    ...HEDGE_OPENERS.filter((p) => lower.includes(p)),
  ];
}

export function stage2Soft(input) {
  const text = input || '';
  const sentences = splitSentences(text);

  const [burstVal, burstBand] = burstinessOf(sentences);
  const [openVal, openBand] = openingVariety(sentences);
  const [specVal, specBand] = specificity(text, sentences);
  const fillers = fillerHitsOf(text);
  const fillerBand = fillers.length >= 3 ? 'high' : fillers.length >= 1 ? 'medium' : 'low';

  const findings = [
    {
      metric: 'sentence_length_variance',
      value: burstVal,
      band: burstBand,
      note: `burstiness=${burstVal} (lower = more uniform = more AI-like)`,
    },
    {
      metric: 'opening_variety',
      value: openVal,
      band: openBand,
      note: `unique-opener ratio=${openVal} (lower = more repetitive openings)`,
    },
    {
      metric: 'specificity',
      value: specVal,
      band: specBand,
      note: `concrete-detail density=${specVal} per sentence (lower = vaguer)`,
    },
    {
      metric: 'filler_presence',
      value: fillers.length,
      band: fillerBand,
      note: `${fillers.length} filler/hedge phrase(s) matched`,
    },
  ];

  const score = clamp(findings.reduce((sum, f) => sum + BAND_WEIGHT[f.band], 0), 0, 100);
  const band = score >= 60 ? 'high' : score >= 30 ? 'medium' : 'low';
  const flagged = findings.filter((f) => f.band !== 'low').map((f) => f.metric);
  const summary = flagged.length === 0
    ? 'Overall rhythm reads naturally; no soft-check metric flagged.'
    : `Flagged metrics: ${flagged.join(', ')}.`;

  return { findings, fillerHits: fillers, score, band, summary };
}

// ===========================================================================
// Stage 3 — weighted statistical detector
// ===========================================================================
//
// The most holistically-tuned of the three: burstiness, formulaic-phrase
// density, transition density, lexical smoothness, structured-answer shape,
// compressibility and passive-voice density, combined as a weighted mean.
// Refuses to guess below 80 words, because it genuinely cannot.

const AI_MARKERS = [
  /\bas an ai\b/is, /\bi cannot\b/is, /\bit is important to note\b/is,
  /\bdelve\b/is, /\bnuanced\b/is, /\btestament to\b/is, /\bunlock\b/is,
  /\bcomprehensive\b/is, /\bin conclusion\b/is, /\boverall\b/is,
  /\bnot only [\s\S]* but also\b/is, /\bwhile [\s\S]* it is also\b/is,
];

const STAGE3_TRANSITIONS = [
  'first', 'second', 'third', 'moreover', 'furthermore', 'however', 'therefore',
  'ultimately', 'additionally', 'in summary', 'in conclusion', 'on the other hand',
];

// Added by the source repo on top of the detector it inherited: passive
// constructions are over-represented in unedited LLM prose relative to
// active-voice human writing on the same subject.
const PASSIVE_PATTERN =
  /\b(is|are|was|were|be|been|being)\s+\w+ed\b|\b(is|are|was|were|be|been|being)\s+\w+en\b/gi;

export const DETECTION_CAVEATS = [
  'Do not use this as proof of authorship or misconduct.',
  'Paraphrasing, editing, domain style, ESL writing, templates, and short samples can distort results.',
  'For high-stakes use, compare against known writing samples and require human review.',
];

function stage3Sentences(text) {
  return text.split(/(?<=[.!?。！？])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

function stage3Words(text) {
  return text.toLowerCase().match(/[A-Za-z][A-Za-z'\-]*|[一-鿿]/g) ?? [];
}

function scoreToVerdict(score) {
  if (score >= 70) return 'high_ai_likelihood';
  if (score >= 45) return 'mixed_or_uncertain';
  return 'low_ai_likelihood';
}

export const STAGE3_MIN_WORDS = 80;

export function stage3Hard(input) {
  const raw = input || '';
  const normalized = raw.replace(/\s+/g, ' ').trim();
  const words = stage3Words(normalized);
  const sentences = stage3Sentences(raw);
  const wordCount = words.length;

  if (wordCount < STAGE3_MIN_WORDS) {
    return {
      score: 0,
      verdict: 'insufficient_text',
      confidence: 'low',
      wordCount,
      conclusion: 'The sample is too short for a meaningful hard-detector estimate.',
      signals: [],
      caveats: [`Provide at least ~${STAGE3_MIN_WORDS} words for a less noisy estimate.`],
      source: 'vendored',
    };
  }

  const sentenceLengths = sentences.length
    ? sentences.map((s) => Math.max(1, stage3Words(s).length))
    : [wordCount];
  const avgLen = mean(sentenceLengths);
  const stdevLen = sentenceLengths.length > 1 ? pstdev(sentenceLengths) : 0;
  const burstiness = avgLen ? stdevLen / avgLen : 0;

  const uniqueRatio = new Set(words).size / wordCount;
  const markerHits = AI_MARKERS.filter((re) => re.test(normalized)).length;
  const lowerNormalized = normalized.toLowerCase();
  const transitionHits = STAGE3_TRANSITIONS.reduce((sum, t) => sum + countOccurrences(lowerNormalized, t), 0);
  const listishLines = matchCount(raw, /^[\s]*(?:[-*•]|\d+[.)])\s+/gm);
  const headingishLines = matchCount(raw, /^\s{0,3}#{1,3}\s+|^\s{0,3}[A-Z][A-Za-z ]{3,}:\s*$/gm);
  const rawBytes = Buffer.byteLength(normalized, 'utf8');
  const compressed = deflateSync(Buffer.from(normalized, 'utf8')).length;
  const compressionRatio = compressed / Math.max(1, rawBytes);
  const passiveHits = matchCount(normalized, PASSIVE_PATTERN);
  const passiveDensity = passiveHits / Math.max(1, sentences.length);

  const signals = [
    {
      name: 'low_burstiness',
      value: clamp01((0.62 - burstiness) / 0.62),
      weight: 0.18,
      note: `Sentence-length variation is ${burstiness < 0.35 ? 'low' : 'normal'}; burstiness=${burstiness.toFixed(2)}.`,
    },
    {
      name: 'formulaic_markers',
      value: clamp01(markerHits / 5),
      weight: 0.20,
      note: `Matched ${markerHits} common AI-like phrase patterns.`,
    },
    {
      name: 'transition_density',
      value: clamp01((transitionHits / Math.max(1, wordCount)) * 55),
      weight: 0.12,
      note: `Found ${transitionHits} explicit discourse transitions across ${wordCount} words.`,
    },
    {
      name: 'lexical_smoothness',
      value: clamp01((0.62 - uniqueRatio) / 0.32),
      weight: 0.16,
      note: `Unique-token ratio=${uniqueRatio.toFixed(2)}; lower values can indicate templated prose.`,
    },
    {
      name: 'structured_answer_shape',
      value: clamp01((listishLines + headingishLines) / 8),
      weight: 0.10,
      note: `Detected ${listishLines} list-like lines and ${headingishLines} heading-like lines.`,
    },
    {
      name: 'compressibility',
      value: clamp01((0.55 - compressionRatio) / 0.28),
      weight: 0.12,
      note: `Compression ratio=${compressionRatio.toFixed(2)}; highly compressible text may be repetitive.`,
    },
    {
      name: 'passive_voice_density',
      value: clamp01((passiveDensity - 0.15) / 0.5),
      weight: 0.12,
      note: `Passive-construction density=${passiveDensity.toFixed(2)} per sentence.`,
    },
  ];

  const weighted = signals.reduce((sum, s) => sum + s.value * s.weight, 0);
  const totalWeight = signals.reduce((sum, s) => sum + s.weight, 0);
  const score = pyRound((weighted / totalWeight) * 100);
  const verdict = scoreToVerdict(score);
  const confidence = wordCount >= 250 ? 'medium' : 'low';

  const conclusion = {
    high_ai_likelihood: `AI-like signals are present, but this ${confidence}-confidence score is a risk estimate rather than proof.`,
    mixed_or_uncertain: `The sample shows mixed AI-like and human-like signals, so the result is uncertain at ${score}/100.`,
    low_ai_likelihood: 'AI-like signals are limited in this sample, though the result remains an imperfect estimate.',
  }[verdict];

  return {
    score,
    verdict,
    confidence,
    wordCount,
    conclusion,
    signals,
    caveats: [...DETECTION_CAVEATS],
    source: 'vendored',
  };
}

/** Strongest signals first, by weighted contribution — Stage3.strongest_signals. */
export function strongestSignals(stage3, limit = 4) {
  return [...stage3.signals]
    .sort((a, b) => b.value * b.weight - a.value * a.weight || b.weight - a.weight)
    .slice(0, limit);
}

// ===========================================================================
// Combined pipeline
// ===========================================================================

/** Stage 3 carries the most weight as the most holistically tuned signal set. */
export const STAGE_WEIGHTS = { stage1: 0.25, stage2: 0.30, stage3: 0.45 };

/**
 * Risk bands, keyed on the HUMAN-writing percentage. "Very Low" means a very
 * low count of AI-writing signals, i.e. the best outcome.
 */
export const RISK_BANDS = [
  [95, 'Very Low'],
  [90, 'Low'],
  [80, 'Moderate'],
  [70, 'Elevated'],
  [0, 'High'],
];

export function bandFor(humanPct) {
  for (const [floor, name] of RISK_BANDS) {
    if (humanPct >= floor) return name;
  }
  return 'High';
}

/**
 * Flattens the three stages into one list of "here is exactly what fired",
 * which is the part worth putting in front of a person. Sorted most-repeated
 * first so the UI can show the top few without deciding for itself.
 */
function firedSignals(s1, s2, s3) {
  const out = [];
  for (const h of s1.hits) {
    out.push({
      stage: 1,
      kind: h.category,
      label: h.marker,
      count: h.count,
      contexts: h.contexts,
    });
  }
  if (s1.emDashPer100Words >= 1.0) {
    out.push({
      stage: 1,
      kind: 'em_dash_density',
      label: 'em dash density',
      count: s1.emDashCount,
      contexts: [`${s1.emDashPer100Words} em dashes per 100 words`],
    });
  }
  for (const f of s2.findings) {
    if (f.band === 'low') continue;
    out.push({ stage: 2, kind: f.metric, label: f.metric, count: 1, contexts: [f.note] });
  }
  if (s2.fillerHits.length > 0) {
    out.push({
      stage: 2,
      kind: 'filler_phrase',
      label: 'filler/hedge phrases',
      count: s2.fillerHits.length,
      contexts: s2.fillerHits,
    });
  }
  for (const sig of strongestSignals(s3)) {
    if (sig.value <= 0) continue;
    out.push({ stage: 3, kind: sig.name, label: sig.name, count: 1, contexts: [sig.note] });
  }
  return out;
}

/**
 * Run all three stages and combine them into one human-writing confidence
 * percentage with a named risk band.
 *
 * Synchronous and pure — no I/O, no clock, no randomness — so it is safe to
 * call from a scoring criterion for every one of 28 candidate answers.
 *
 * @param {string} text
 * @returns {{
 *   humanConfidencePct: number, combinedAiScore: number, band: string,
 *   needsReview: boolean, headline: string, wordCount: number,
 *   signals: Array<object>, caveats: string[], stages: object, isHeuristic: true
 * }}
 */
export function runDetection(text) {
  const stage1 = stage1Lexicon(text);
  const stage2 = stage2Soft(text);
  const stage3 = stage3Hard(text);

  const combined =
    STAGE_WEIGHTS.stage1 * stage1.score +
    STAGE_WEIGHTS.stage2 * stage2.score +
    STAGE_WEIGHTS.stage3 * stage3.score;
  const combinedAiScore = clamp(pyRound(combined), 0, 100);
  const humanConfidencePct = 100 - combinedAiScore;
  const band = bandFor(humanConfidencePct);

  return {
    humanConfidencePct,
    combinedAiScore,
    band,
    // An exact, citable marker is worth surfacing even when the arithmetic
    // looks fine — so this is independent of the numeric score.
    needsReview: stage1.hasHits,
    headline: `${humanConfidencePct}% — ${band} (combined AI-likelihood ${combinedAiScore}/100)`,
    wordCount: stage1.wordCount,
    signals: firedSignals(stage1, stage2, stage3),
    caveats: [...DETECTION_CAVEATS],
    stages: {
      lexicon: { score: stage1.score, summary: stage1.summary, emDashPer100Words: stage1.emDashPer100Words },
      stylistic: { score: stage2.score, band: stage2.band, summary: stage2.summary, findings: stage2.findings },
      statistical: {
        score: stage3.score,
        verdict: stage3.verdict,
        confidence: stage3.confidence,
        conclusion: stage3.conclusion,
        wordCount: stage3.wordCount,
      },
    },
    // Restated on the wire so no client, log line or screenshot can present
    // this number as a verdict. See the module header.
    isHeuristic: true,
  };
}

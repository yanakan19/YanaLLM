// Fidelity tests for the JavaScript port of YanaAIDetection.
//
// The GOLDEN VALUES below are not invented: they were produced by running the
// original Python pipeline (github.com/yanakan19/YanaAIDetection,
// `python3 tests/test_pipeline.py` + a JSON dump of each stage) over the two
// fixture texts in tests/fixtures/aidetect/, which are byte-for-byte copies of
// that repo's own examples/. Every stage score, band, verdict, summary string
// and signal value is pinned, so this proves the port is FAITHFUL rather than
// merely "similar" — if someone tweaks a threshold here, these fail.
//
// The one known divergence is documented at the bottom of this file.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  stage1Lexicon,
  stage2Soft,
  stage3Hard,
  runDetection,
  pyRound,
  bandFor,
  STAGE_WEIGHTS,
  DETECTION_CAVEATS,
} from '../server/aiDetection.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(path.join(dir, 'fixtures', 'aidetect', `${name}.txt`), 'utf8');

const AI_SAMPLE = fixture('sample_ai_like');
const HUMAN_SAMPLE = fixture('sample_human_like');

describe('pyRound reproduces Python round()', () => {
  it('rounds exact halves to even, not up', () => {
    expect(pyRound(0.5)).toBe(0);
    expect(pyRound(1.5)).toBe(2);
    expect(pyRound(2.5)).toBe(2);
    expect(pyRound(3.5)).toBe(4);
    expect(pyRound(-0.5)).toBe(0);
    expect(pyRound(-1.5)).toBe(-2);
  });

  it('rounds non-halves normally, and honours digits', () => {
    expect(pyRound(2.4)).toBe(2);
    expect(pyRound(2.6)).toBe(3);
    expect(pyRound(0.20125, 3)).toBe(0.201);
    expect(pyRound(1.005, 2)).toBe(1);
  });

  it('differs from Math.round exactly where Python does', () => {
    expect(pyRound(2.5)).not.toBe(Math.round(2.5));
  });
});

// ---------------------------------------------------------------------------
// Stage 1 — Wikipedia lexicon/pattern filter
// ---------------------------------------------------------------------------

describe('stage 1 — lexicon/pattern filter', () => {
  it('matches the Python golden output on the AI-ish fixture', () => {
    const r = stage1Lexicon(AI_SAMPLE);
    expect(r.score).toBe(68);
    expect(r.wordCount).toBe(116);
    expect(r.emDashPer100Words).toBe(0);
    expect(r.hasHits).toBe(true);
    expect(r.summary).toBe('Flagged: high transition-word density (x3), unlock (x1), nuanced (x1)');
    expect(r.hits.map((h) => [h.category, h.marker, h.count])).toEqual([
      ['overused_vocabulary', 'unlock', 1],
      ['overused_vocabulary', 'nuanced', 1],
      ['overused_vocabulary', 'comprehensive', 1],
      ['stock_phrase', 'it is important to note', 1],
      ['rhetorical_pattern', 'not_only_but_also', 1],
      ['transition_padding', 'high transition-word density', 3],
    ]);
  });

  it('matches the Python golden output on the human fixture', () => {
    const r = stage1Lexicon(HUMAN_SAMPLE);
    expect(r.score).toBe(0);
    expect(r.wordCount).toBe(101);
    expect(r.hits).toEqual([]);
    expect(r.hasHits).toBe(false);
    expect(r.summary).toBe('No Wikipedia-documented AI-writing markers found.');
  });

  it('scores the AI-ish sample above the human one', () => {
    expect(stage1Lexicon(AI_SAMPLE).score).toBeGreaterThan(stage1Lexicon(HUMAN_SAMPLE).score);
  });

  it('quotes the surrounding context for every hit, not just the word', () => {
    const hit = stage1Lexicon(AI_SAMPLE).hits.find((h) => h.marker === 'unlock');
    expect(hit.contexts[0]).toContain('unlock');
    expect(hit.contexts[0].length).toBeGreaterThan('unlock'.length);
  });

  it('caps a single repeated marker at 3x its category weight', () => {
    // 'delve' is weight 6; 20 repeats must not run away with the score.
    const spam = `${'I delve into it. '.repeat(20)}`;
    const r = stage1Lexicon(spam);
    const delve = r.hits.find((h) => h.marker === 'delve');
    expect(delve.count).toBe(20);
    expect(r.score).toBeLessThanOrEqual(100);
    expect(r.score).toBeLessThan(6 * 20);
  });

  it('counts em dashes and "--" together, and flags density at 1 per 100 words', () => {
    const r = stage1Lexicon('one — two -- three four five');
    expect(r.emDashCount).toBe(2);
    expect(r.hasHits).toBe(true);
  });

  it('does not flag transition words used sparingly', () => {
    const sparse = `Moreover it rained. ${'The dog slept on the mat by the door. '.repeat(30)}`;
    expect(stage1Lexicon(sparse).hits.some((h) => h.category === 'transition_padding')).toBe(false);
  });

  it('detects the not-only-but-also pattern', () => {
    const r = stage1Lexicon('It is not only fast but also cheap.');
    expect(r.hits.map((h) => h.marker)).toContain('not_only_but_also');
  });

  it('handles empty and null input without throwing', () => {
    for (const input of ['', null, undefined]) {
      const r = stage1Lexicon(input);
      expect(r.score).toBe(0);
      expect(r.wordCount).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Stage 2 — deterministic stylistic self-check
// ---------------------------------------------------------------------------

describe('stage 2 — stylistic self-check', () => {
  it('matches the Python golden output on the AI-ish fixture', () => {
    const r = stage2Soft(AI_SAMPLE);
    expect(r.score).toBe(48);
    expect(r.band).toBe('medium');
    expect(r.summary).toBe('Flagged metrics: sentence_length_variance, specificity.');
    expect(r.findings.map((f) => [f.metric, f.value, f.band])).toEqual([
      ['sentence_length_variance', 0.201, 'high'],
      ['opening_variety', 1.0, 'low'],
      ['specificity', 0.0, 'high'],
      ['filler_presence', 0, 'low'],
    ]);
    expect(r.fillerHits).toEqual([]);
  });

  it('matches the Python golden output on the human fixture', () => {
    const r = stage2Soft(HUMAN_SAMPLE);
    expect(r.score).toBe(48);
    expect(r.band).toBe('medium');
    expect(r.findings.map((f) => [f.metric, f.value, f.band])).toEqual([
      ['sentence_length_variance', 0.147, 'high'],
      ['opening_variety', 1.0, 'low'],
      ['specificity', 0.17, 'high'],
      ['filler_presence', 0, 'low'],
    ]);
  });

  it('is deterministic — the same text always scores the same', () => {
    const a = stage2Soft(AI_SAMPLE);
    const b = stage2Soft(AI_SAMPLE);
    expect(a).toEqual(b);
  });

  it('flags filler and hedge phrases by name', () => {
    const r = stage2Soft(
      'I am passionate about this. I believe that i can help. At the end of the day it matters.',
    );
    expect(r.fillerHits).toContain('i am passionate about');
    expect(r.fillerHits).toContain('at the end of the day');
    expect(r.fillerHits).toContain('i believe');
    expect(r.findings.find((f) => f.metric === 'filler_presence').band).toBe('high');
  });

  it('rates uniform sentence lengths as high risk and varied ones as low', () => {
    const uniform = Array.from({ length: 8 }, () => 'The quick brown fox jumps over lazy dogs today.').join(' ');
    const varied = 'Short. The considered and rather lengthy alternative sentence stretches on for a good while yet. Fine. Another one that goes on and on and on with plenty of extra words attached to it.';
    const uniformBand = stage2Soft(uniform).findings[0].band;
    const variedBand = stage2Soft(varied).findings[0].band;
    expect(uniformBand).toBe('high');
    expect(variedBand).toBe('low');
  });

  it('rewards concrete detail — names, numbers, quotes', () => {
    const vague = 'It improves things. It helps a lot. It makes the process better overall for people.';
    const concrete = 'Mina cut the build from 42 minutes to 9 on the Fastly edge. The "cold start" fix landed Tuesday.';
    expect(stage2Soft(concrete).findings[2].value).toBeGreaterThan(stage2Soft(vague).findings[2].value);
  });
});

// ---------------------------------------------------------------------------
// Stage 3 — weighted statistical detector
// ---------------------------------------------------------------------------

describe('stage 3 — statistical detector', () => {
  it('refuses to guess below 80 words', () => {
    const r = stage3Hard('Too short to analyze.');
    expect(r.verdict).toBe('insufficient_text');
    expect(r.score).toBe(0);
    expect(r.signals).toEqual([]);
    expect(r.caveats[0]).toMatch(/at least ~80 words/);
  });

  it('matches the Python golden output on the AI-ish fixture', () => {
    const r = stage3Hard(AI_SAMPLE);
    expect(r.score).toBe(44);
    expect(r.verdict).toBe('low_ai_likelihood');
    expect(r.confidence).toBe('low');
    expect(r.wordCount).toBe(116);
    const byName = Object.fromEntries(r.signals.map((s) => [s.name, s]));
    expect(byName.low_burstiness.value).toBeCloseTo(0.6756978924, 9);
    expect(byName.formulaic_markers.value).toBe(1);
    expect(byName.formulaic_markers.note).toBe('Matched 7 common AI-like phrase patterns.');
    expect(byName.transition_density.value).toBe(1);
    expect(byName.transition_density.note).toBe('Found 6 explicit discourse transitions across 116 words.');
    expect(byName.lexical_smoothness.value).toBe(0);
    expect(byName.structured_answer_shape.value).toBe(0);
    expect(byName.passive_voice_density.value).toBe(0);
  });

  it('matches the Python golden output on the human fixture', () => {
    const r = stage3Hard(HUMAN_SAMPLE);
    expect(r.score).toBe(20);
    expect(r.verdict).toBe('low_ai_likelihood');
    expect(r.wordCount).toBe(101);
    const byName = Object.fromEntries(r.signals.map((s) => [s.name, s]));
    expect(byName.low_burstiness.value).toBeCloseTo(0.7625987105, 9);
    expect(byName.formulaic_markers.value).toBe(0);
    expect(byName.transition_density.value).toBeCloseTo(0.5445544554, 9);
  });

  it('scores the AI-ish sample above the human one', () => {
    expect(stage3Hard(AI_SAMPLE).score).toBeGreaterThan(stage3Hard(HUMAN_SAMPLE).score);
  });

  it('weights sum to 1 and every signal names the statistic behind it', () => {
    const r = stage3Hard(AI_SAMPLE);
    expect(r.signals.reduce((s, x) => s + x.weight, 0)).toBeCloseTo(1, 6);
    for (const s of r.signals) {
      expect(typeof s.note).toBe('string');
      expect(s.note.length).toBeGreaterThan(0);
      expect(s.value).toBeGreaterThanOrEqual(0);
      expect(s.value).toBeLessThanOrEqual(1);
    }
  });

  it('picks up list and heading shape', () => {
    const listy = [
      '# Overview',
      '- first point that is reasonably long and wordy for the counter',
      '- second point that is reasonably long and wordy for the counter',
      '1. third point that is reasonably long and wordy for the counter',
      '2. fourth point that is reasonably long and wordy for the counter',
      'Summary:',
      'The rest of this paragraph exists only so the sample clears the eighty word floor that stage three enforces before it is willing to produce any estimate at all, which it does by padding with ordinary filler words here.',
    ].join('\n');
    const s = stage3Hard(listy).signals.find((x) => x.name === 'structured_answer_shape');
    expect(s.value).toBeGreaterThan(0);
  });

  it('picks up passive voice density', () => {
    const passive = `${'The report was written and the data was collected and the results were reviewed. '.repeat(6)}`;
    const s = stage3Hard(passive).signals.find((x) => x.name === 'passive_voice_density');
    expect(s.value).toBeGreaterThan(0);
  });

  it('carries the "not proof" caveats on every result', () => {
    expect(stage3Hard(AI_SAMPLE).caveats).toEqual(DETECTION_CAVEATS);
    expect(DETECTION_CAVEATS.join(' ')).toMatch(/not use this as proof/i);
    expect(DETECTION_CAVEATS.join(' ')).toMatch(/ESL/);
  });
});

// ---------------------------------------------------------------------------
// Combined pipeline
// ---------------------------------------------------------------------------

describe('runDetection — combined report', () => {
  it('matches the Python golden headline for both fixtures', () => {
    const ai = runDetection(AI_SAMPLE);
    expect(ai.combinedAiScore).toBe(51);
    expect(ai.humanConfidencePct).toBe(49);
    expect(ai.band).toBe('High');
    expect(ai.needsReview).toBe(true);
    expect(ai.headline).toBe('49% — High (combined AI-likelihood 51/100)');

    const human = runDetection(HUMAN_SAMPLE);
    expect(human.combinedAiScore).toBe(23);
    expect(human.humanConfidencePct).toBe(77);
    expect(human.band).toBe('Elevated');
    expect(human.needsReview).toBe(false);
    expect(human.headline).toBe('77% — Elevated (combined AI-likelihood 23/100)');
  });

  it('rates the human-written fixture as more human than the AI-ish one', () => {
    expect(runDetection(HUMAN_SAMPLE).humanConfidencePct)
      .toBeGreaterThan(runDetection(AI_SAMPLE).humanConfidencePct);
  });

  it('uses the source repo stage weights', () => {
    expect(STAGE_WEIGHTS).toEqual({ stage1: 0.25, stage2: 0.3, stage3: 0.45 });
    expect(STAGE_WEIGHTS.stage1 + STAGE_WEIGHTS.stage2 + STAGE_WEIGHTS.stage3).toBeCloseTo(1, 6);
  });

  it('bands the human percentage exactly as the source table does', () => {
    expect(bandFor(100)).toBe('Very Low');
    expect(bandFor(95)).toBe('Very Low');
    expect(bandFor(94)).toBe('Low');
    expect(bandFor(90)).toBe('Low');
    expect(bandFor(89)).toBe('Moderate');
    expect(bandFor(80)).toBe('Moderate');
    expect(bandFor(79)).toBe('Elevated');
    expect(bandFor(70)).toBe('Elevated');
    expect(bandFor(69)).toBe('High');
    expect(bandFor(0)).toBe('High');
  });

  it('flags "review recommended" from a stage 1 hit regardless of the number', () => {
    // A single exact marker in otherwise unremarkable prose: the arithmetic
    // stays mild but the citable tell is still surfaced.
    const r = runDetection('The team met on Tuesday. It is important to note the door sticks.');
    expect(r.needsReview).toBe(true);
  });

  it('names the specific signals that fired, with context', () => {
    const r = runDetection(AI_SAMPLE);
    const labels = r.signals.map((s) => s.label);
    expect(labels).toContain('unlock');
    expect(labels).toContain('it is important to note');
    expect(labels).toContain('not_only_but_also');
    for (const s of r.signals) {
      expect([1, 2, 3]).toContain(s.stage);
      expect(Array.isArray(s.contexts)).toBe(true);
      expect(s.contexts.length).toBeGreaterThan(0);
    }
  });

  it('reports nothing fired on text with no markers at all', () => {
    const r = runDetection('Rain.');
    expect(r.signals.filter((s) => s.stage === 1)).toEqual([]);
    expect(r.humanConfidencePct).toBeGreaterThan(0);
  });

  it('always carries the heuristic flag and the caveats', () => {
    const r = runDetection(HUMAN_SAMPLE);
    expect(r.isHeuristic).toBe(true);
    expect(r.caveats).toEqual(DETECTION_CAVEATS);
  });

  it('is pure — no state carries between calls', () => {
    const first = runDetection(AI_SAMPLE);
    runDetection(HUMAN_SAMPLE);
    runDetection('something else entirely with different words in it');
    expect(runDetection(AI_SAMPLE)).toEqual(first);
  });

  it('survives empty, whitespace and non-string input', () => {
    for (const input of ['', '   ', null, undefined]) {
      const r = runDetection(input);
      expect(r.humanConfidencePct).toBeGreaterThanOrEqual(0);
      expect(r.humanConfidencePct).toBeLessThanOrEqual(100);
    }
  });
});

// ---------------------------------------------------------------------------
// KNOWN DIVERGENCE FROM THE PYTHON ORIGINAL
// ---------------------------------------------------------------------------
//
// Stage 3's `compressibility` signal compresses the normalised text and uses
// the ratio. Node's bundled zlib emits a slightly SMALLER deflate stream than
// CPython's for the same input (489 vs 499 bytes on the AI fixture — about
// 2%), at every compression level. That is a zlib build difference, not a
// porting mistake, and it cannot be tuned away from JavaScript.
//
// It moves the reported compression ratio by ~0.01. On both fixtures the
// signal clamps to 0 either way, so the golden scores above are unaffected;
// on text sitting exactly on the 0.55 threshold the JS value can be up to
// ~0.04 higher, worth at most ~0.5 points of stage 3's 0-100 score and ~0.2
// of the combined score. Documented rather than hidden.
describe('known divergence: zlib build', () => {
  it('compression ratio stays within 0.02 of the Python-observed value', () => {
    const ai = stage3Hard(AI_SAMPLE).signals.find((s) => s.name === 'compressibility');
    const ratio = Number(/ratio=([\d.]+)/.exec(ai.note)[1]);
    expect(Math.abs(ratio - 0.58)).toBeLessThanOrEqual(0.02);
  });
});

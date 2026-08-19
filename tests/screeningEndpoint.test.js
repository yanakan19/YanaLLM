// HTTP-level cover for AI-writing screening and rewrite mode: boots the real
// express app on an ephemeral port with the router client mocked (same pattern
// as tests/codeEndpoint.test.js), so a full request produces a real SSE stream
// without a live router.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('../server/freellmapiClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  callAgentModel: vi.fn(),
  probeRouter: vi.fn(async () => ({ reachable: true, checkedAt: Date.now(), latencyMs: 1 })),
}));

import { callAgentModel } from '../server/freellmapiClient.js';
import { app, validateChatRequest, validateScreenRequest, resetRateLimiters, CHAT_MODES } from '../server/index.js';
import { runDetection } from '../server/aiDetection.js';

const FORMULAIC = [
  'In conclusion, it is important to note that the modern workplace is evolving at an unprecedented pace.',
  'Moreover, organizations must adopt a comprehensive approach to communication and long-term planning.',
  'Furthermore, leaders should recognize that productivity is not only about output, but also about creating',
  'a nuanced environment where employees can thrive. Ultimately, the most effective teams unlock the potential',
  'of each individual. Overall, a balanced approach provides a strong foundation for future success.',
].join(' ');

const PLAIN = [
  'I rewrote the opening after lunch because the first version sounded like a memo nobody would finish.',
  'The useful detail was the small note about which door stuck whenever it rained.',
  'Mina disagreed with the estimate. We walked the spreadsheet and found two assumptions that were simply old.',
  'That did not make the meeting exciting, but it made the next step obvious.',
  'By Friday the patch was smaller than the proposal and easier to defend.',
].join(' ');

let base;
let server;

beforeAll(async () => {
  process.env.FREELLMAPI_BASE_URL = 'http://router.test';
  process.env.FREELLMAPI_API_KEY = 'test-key';
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  delete process.env.FREELLMAPI_BASE_URL;
  delete process.env.FREELLMAPI_API_KEY;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  resetRateLimiters();
  callAgentModel.mockImplementation(async ({ model }) => ({ ok: true, model, content: PLAIN }));
});

const postChat = (body) =>
  fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const postScreen = (body) =>
  fetch(`${base}/api/screen`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

async function readEvents(res) {
  const text = await res.text();
  return text
    .split('\n\n')
    .map((c) => c.trim())
    .filter((c) => c.startsWith('data:'))
    .map((c) => JSON.parse(c.slice(5).trim()));
}

const resultOf = (events) => events.find((e) => e.type === 'result')?.result;

// ---------------------------------------------------------------------------
// validateChatRequest — the absent-key convention still holds
// ---------------------------------------------------------------------------

describe('validateChatRequest — screen and rewrite', () => {
  it('leaves a plain request exactly as it was', () => {
    expect(validateChatRequest({ message: 'hi' })).toEqual({ message: 'hi' });
  });

  it('echoes screen only when supplied', () => {
    expect(validateChatRequest({ message: 'hi', screen: true })).toEqual({ message: 'hi', screen: true });
    expect(validateChatRequest({ message: 'hi', screen: false })).toEqual({ message: 'hi', screen: false });
    expect(validateChatRequest({ message: 'hi' }).screen).toBeUndefined();
  });

  it('rejects a non-boolean screen', () => {
    const out = validateChatRequest({ message: 'hi', screen: 'yes' });
    expect(out.error.status).toBe(400);
    expect(out.error.body.error).toBe('invalid_screen');
  });

  it('rewrite mode activates screening, the way code mode activates language', () => {
    expect(validateChatRequest({ message: FORMULAIC, mode: 'rewrite' }))
      .toEqual({ message: FORMULAIC, mode: 'rewrite', screen: true });
    // An explicit screen:false alongside it is overridden, not honoured.
    expect(validateChatRequest({ message: FORMULAIC, mode: 'rewrite', screen: false }).screen).toBe(true);
  });

  it('screening layers onto code mode without disturbing it', () => {
    expect(validateChatRequest({ message: 'hi', mode: 'code', language: 'python', screen: true }))
      .toEqual({ message: 'hi', mode: 'code', language: 'python', screen: true });
  });

  it('still rejects language outside code mode, including in rewrite mode', () => {
    const out = validateChatRequest({ message: 'hi', mode: 'rewrite', language: 'python' });
    expect(out.error.body.error).toBe('language_requires_code_mode');
  });

  it('lists rewrite among the supported modes', () => {
    expect(CHAT_MODES).toContain('rewrite');
    const out = validateChatRequest({ message: 'hi', mode: 'nope' });
    expect(out.error.body.supportedModes).toEqual(CHAT_MODES);
  });
});

// ---------------------------------------------------------------------------
// /api/screen
// ---------------------------------------------------------------------------

describe('validateScreenRequest', () => {
  it('accepts and trims text', () => {
    expect(validateScreenRequest({ text: '  hello  ' })).toEqual({ text: 'hello' });
  });

  it('rejects a non-object body, a missing text, and an empty one', () => {
    expect(validateScreenRequest(null).error.body.error).toBe('invalid_body');
    expect(validateScreenRequest([]).error.body.error).toBe('invalid_body');
    expect(validateScreenRequest({}).error.body.error).toBe('invalid_text');
    expect(validateScreenRequest({ text: 42 }).error.body.error).toBe('invalid_text');
    expect(validateScreenRequest({ text: '   ' }).error.body.error).toBe('empty_text');
  });

  it('rejects an over-long body with 413', () => {
    const out = validateScreenRequest({ text: 'a'.repeat(200_000) });
    expect(out.error.status).toBe(413);
    expect(out.error.body.error).toBe('text_too_long');
  });
});

describe('POST /api/screen', () => {
  it('returns the full report with the same numbers the module produces', async () => {
    const res = await postScreen({ text: FORMULAIC });
    expect(res.status).toBe(200);
    const body = await res.json();
    const direct = runDetection(FORMULAIC);
    expect(body.humanConfidencePct).toBe(direct.humanConfidencePct);
    expect(body.band).toBe(direct.band);
    expect(body.combinedAiScore).toBe(direct.combinedAiScore);
    expect(body.headline).toBe(direct.headline);
  });

  it('names the specific signals that fired, not just a number', async () => {
    const body = await (await postScreen({ text: FORMULAIC })).json();
    const labels = body.signals.map((s) => s.label);
    expect(labels).toContain('it is important to note');
    expect(labels).toContain('nuanced');
    expect(body.signals.every((s) => s.contexts.length > 0)).toBe(true);
  });

  it('always carries the heuristic framing and never claims to predict other tools', async () => {
    const body = await (await postScreen({ text: PLAIN })).json();
    expect(body.heuristic).toBe(true);
    expect(body.isHeuristic).toBe(true);
    expect(body.predictsThirdPartyDetectors).toBe(false);
    expect(body.disclaimer).toMatch(/not a verdict on authorship/i);
    expect(body.disclaimer).toMatch(/non-native English/i);
    expect(body.disclaimer).toMatch(/third-party detector/i);
    expect(body.caveats.join(' ')).toMatch(/not use this as proof/i);
  });

  it('rates the plain sample as more human than the formulaic one', async () => {
    const a = await (await postScreen({ text: PLAIN })).json();
    const b = await (await postScreen({ text: FORMULAIC })).json();
    expect(a.humanConfidencePct).toBeGreaterThan(b.humanConfidencePct);
  });

  it('rejects bad input with the documented codes', async () => {
    expect((await postScreen({})).status).toBe(400);
    expect((await postScreen({ text: '' })).status).toBe(400);
    expect((await postScreen({ text: 'a'.repeat(200_000) })).status).toBe(413);
  });

  it('sets rate-limit headers and eventually 429s', async () => {
    const first = await postScreen({ text: PLAIN });
    expect(first.headers.get('X-RateLimit-Limit')).toBeTruthy();
    let last = first;
    for (let i = 0; i < 70 && last.status !== 429; i += 1) {
      last = await postScreen({ text: PLAIN });
    }
    expect(last.status).toBe(429);
    expect(last.headers.get('Retry-After')).toBeTruthy();
  });

  it('is reset by resetRateLimiters, like every other bucket', async () => {
    for (let i = 0; i < 70; i += 1) await postScreen({ text: PLAIN });
    expect((await postScreen({ text: PLAIN })).status).toBe(429);
    resetRateLimiters();
    expect((await postScreen({ text: PLAIN })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// /api/chat — the screening toggle
// ---------------------------------------------------------------------------

describe('POST /api/chat — screening toggle', () => {
  it('attaches nothing when the toggle is off', async () => {
    const result = resultOf(await readEvents(await postChat({ message: 'hello' })));
    expect(result.ok).toBe(true);
    expect(result.screening).toBeUndefined();
    expect(result.criteria.map((c) => c.key)).not.toContain('naturalness');
  });

  it('attaches the screening payload to the existing result event when on', async () => {
    const events = await readEvents(await postChat({ message: 'hello', screen: true }));
    // No new top-level event name was invented for the output.
    expect(events.map((e) => e.type)).not.toContain('screening');
    const result = resultOf(events);
    expect(result.screening.humanConfidencePct).toBe(runDetection(PLAIN).humanConfidencePct);
    expect(result.screening.band).toBe(runDetection(PLAIN).band);
    expect(result.screening.heuristic).toBe(true);
    expect(result.screening.predictsThirdPartyDetectors).toBe(false);
    expect(Array.isArray(result.screening.signals)).toBe(true);
  });

  it('adds the naturalness criterion to the matrix so the council SELECTS on it', async () => {
    const result = resultOf(await readEvents(await postChat({ message: 'hello', screen: true })));
    expect(result.criteria.map((c) => c.key)).toContain('naturalness');
    expect(result.criteria.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(1, 6);
    for (const row of result.matrix) expect(typeof row.criteriaScores.naturalness).toBe('number');
  });

  it('screens every panel answer, not only the winner, reusing the ranking numbers', async () => {
    const result = resultOf(await readEvents(await postChat({ message: 'hello', screen: true })));
    expect(result.screening.panel).toHaveLength(result.matrix.length);
    for (const row of result.matrix) {
      const entry = result.screening.panel.find((p) => p.agentNumber === row.agentNumber);
      expect(entry.humanConfidencePct).toBe(row.criteriaScores.naturalness);
      expect(typeof entry.band).toBe('string');
      expect(entry.rank).toBe(row.rank);
    }
  });

  it('picks the most human-sounding answer out of a mixed panel', async () => {
    let n = 0;
    callAgentModel.mockImplementation(async ({ model }) => {
      n += 1;
      return { ok: true, model, content: n === 1 ? FORMULAIC : PLAIN };
    });
    const result = resultOf(await readEvents(await postChat({ message: 'hello', screen: true })));
    expect(result.winner.content).toBe(PLAIN);
  });

  it('composes with code mode without disturbing the code payload', async () => {
    const CODE = ['Python 3.11.', '', '```python path=a.py', 'import sys', 'print(sys.argv)', '```'].join('\n');
    callAgentModel.mockImplementation(async ({ model }) => ({ ok: true, model, content: CODE }));
    const result = resultOf(
      await readEvents(await postChat({ message: 'a script', mode: 'code', language: 'python', screen: true })),
    );
    expect(result.code.blocks).toHaveLength(1);
    expect(result.code.executed).toBe(false);
    expect(result.criteria.map((c) => c.key)).toContain('hasCode');
    expect(result.criteria.map((c) => c.key)).toContain('naturalness');
    expect(result.screening).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// /api/chat — rewrite mode
// ---------------------------------------------------------------------------

describe('POST /api/chat — rewrite mode', () => {
  it('emits a rewrite-source provenance event BEFORE the result', async () => {
    const events = await readEvents(await postChat({ message: FORMULAIC, mode: 'rewrite' }));
    const types = events.map((e) => e.type);
    expect(types.indexOf('rewrite-source')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('rewrite-source')).toBeLessThan(types.indexOf('result'));
    const src = events.find((e) => e.type === 'rewrite-source');
    expect(src.origin).toBe('message');
    expect(src.chars).toBe(FORMULAIC.length);
    expect(src.truncated).toBe(false);
  });

  it('reports the before/after score and the delta on the result event', async () => {
    const result = resultOf(await readEvents(await postChat({ message: FORMULAIC, mode: 'rewrite' })));
    expect(result.rewrite.mode).toBe('rewrite');
    expect(result.rewrite.before.humanConfidencePct).toBe(runDetection(FORMULAIC).humanConfidencePct);
    expect(result.rewrite.after.humanConfidencePct).toBe(runDetection(PLAIN).humanConfidencePct);
    expect(result.rewrite.deltaPct).toBe(
      result.rewrite.after.humanConfidencePct - result.rewrite.before.humanConfidencePct,
    );
    expect(result.rewrite.deltaPct).toBeGreaterThan(0);
  });

  it('lists the specific tells in the original and in the rewrite', async () => {
    const result = resultOf(await readEvents(await postChat({ message: FORMULAIC, mode: 'rewrite' })));
    const beforeLabels = result.rewrite.before.signals.map((s) => s.label);
    expect(beforeLabels).toContain('it is important to note');
    expect(beforeLabels).toContain('nuanced');
    const afterLabels = result.rewrite.after.signals.map((s) => s.label);
    expect(afterLabels).not.toContain('it is important to note');
  });

  it('screens automatically — the toggle does not have to be sent', async () => {
    const result = resultOf(await readEvents(await postChat({ message: FORMULAIC, mode: 'rewrite' })));
    expect(result.screening).toBeDefined();
    expect(result.criteria.map((c) => c.key)).toContain('naturalness');
  });

  it('never claims anything about third-party detectors', async () => {
    const result = resultOf(await readEvents(await postChat({ message: FORMULAIC, mode: 'rewrite' })));
    expect(result.rewrite.heuristic).toBe(true);
    expect(result.rewrite.predictsThirdPartyDetectors).toBe(false);
  });

  it('flags a sample too short for the statistical stage rather than dressing it up', async () => {
    const events = await readEvents(await postChat({ message: 'Make this nicer please.', mode: 'rewrite' }));
    expect(events.find((e) => e.type === 'rewrite-source').shortSample).toBe(true);
    expect(resultOf(events).rewrite.shortSample).toBe(true);
  });

  it('sends the text to rewrite in the USER turn, not as background context', async () => {
    let seen = null;
    callAgentModel.mockImplementation(async ({ model, messages }) => {
      seen = messages;
      return { ok: true, model, content: PLAIN };
    });
    await readEvents(await postChat({ message: FORMULAIC, mode: 'rewrite' }));
    const user = seen.find((m) => m.role === 'user');
    expect(user.content).toContain(FORMULAIC);
    expect(user.content).toMatch(/^Rewrite the following text\./);
    const systems = seen.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    expect(systems).toContain('You are a line editor.');
    // The source text is not duplicated into a system message.
    expect(systems).not.toContain(FORMULAIC);
  });

  it('rejects a rewrite with nothing to rewrite, before the stream opens', async () => {
    const res = await postChat({ message: '   ', mode: 'rewrite' });
    expect(res.status).toBe(400);
    // An empty message is caught by the ordinary empty_message check first.
    expect(['empty_message', 'nothing_to_rewrite']).toContain((await res.json()).error);
  });

  it('is subject to the ordinary chat rate limit, not a bypass', async () => {
    let last;
    for (let i = 0; i < 12; i += 1) last = await postChat({ message: FORMULAIC, mode: 'rewrite' });
    expect(last.status).toBe(429);
  });
});

// ---------------------------------------------------------------------------
// /api/config
// ---------------------------------------------------------------------------

describe('GET /api/config — screening block', () => {
  it('advertises the feature with its honesty flags and the caveats themselves', async () => {
    const cfg = await (await fetch(`${base}/api/config`)).json();
    expect(cfg.screening.enabled).toBe(true);
    expect(cfg.screening.heuristic).toBe(true);
    expect(cfg.screening.predictsThirdPartyDetectors).toBe(false);
    expect(cfg.screening.naturalnessWeight).toBe(0.2);
    expect(cfg.screening.minWordsForStatisticalStage).toBe(80);
    expect(cfg.screening.caveats.length).toBeGreaterThan(0);
    expect(cfg.modes).toEqual(CHAT_MODES);
  });
});

// ---------------------------------------------------------------------------
// MERGE TEST (feat/notes + feat/aidetect): notes mode WITH screening on.
// ---------------------------------------------------------------------------
//
// Neither branch could cover this — each had only its own half. The unit-level
// composition is proved in tests/naturalnessScoring.test.js; this is the wired
// path: one request, both features, both payloads on the one `result` event,
// and both directives in the prompt every agent actually receives.
describe('/api/chat — notes mode with screening on', () => {
  const NOTES_ANSWER = [
    '# Centrifugal Pumps',
    '',
    '## 1. Overview',
    '',
    'A pump moves fluid. The impeller diameter is 412 mm and the rated head is 38 m.',
    'I checked the second figure against the sheet twice because it looked wrong the first time.',
    '',
    '## 2. Key Summary',
    '',
    '- Head depends on impeller diameter.',
    '- Flow depends on speed.',
    '',
    '## 3. Worked Examples Q&A',
    '',
    'Step 1: take the diameter. Result: the head follows.',
    '',
    '## 4. Revision Questions and Answers',
    '',
    'Q: What sets the head? A: The impeller diameter.',
  ].join('\n');

  beforeEach(() => {
    callAgentModel.mockImplementation(async ({ model }) => ({ ok: true, model, content: NOTES_ANSWER }));
  });

  it('validateChatRequest keeps both notes activation and the screen flag', () => {
    expect(validateChatRequest({ message: 'notes please', mode: 'notes', screen: true })).toEqual({
      message: 'notes please',
      mode: 'notes',
      notesFormat: expect.any(String),
      screen: true,
    });
    // ...and the absent-key convention is untouched by the combination.
    expect(validateChatRequest({ message: 'hi' })).toEqual({ message: 'hi' });
  });

  it('puts BOTH result.notes and result.screening on the one result event', async () => {
    const res = await postChat({ message: 'notes on centrifugal pumps', mode: 'notes', screen: true });
    const result = resultOf(await readEvents(res));
    expect(result.ok).toBe(true);
    expect(result.notes).toBeTruthy();
    expect(result.screening).toBeTruthy();
    expect(result.screening.heuristic).toBe(true);
    expect(result.screening.predictsThirdPartyDetectors).toBe(false);
    expect(result.screening.humanConfidencePct).toBe(runDetection(NOTES_ANSWER).humanConfidencePct);
  });

  it('scores on the notes criteria AND naturalness, summing to 1', async () => {
    const res = await postChat({ message: 'notes on centrifugal pumps', mode: 'notes', screen: true });
    const result = resultOf(await readEvents(res));
    const keys = result.criteria.map((c) => c.key);
    // Notes criteria present...
    expect(keys).toContain('proseDiscipline');
    expect(keys).toContain('faithfulness');
    // ...NOT the chat ones they replace...
    expect(keys).not.toContain('actionability');
    // ...plus naturalness, last.
    expect(keys[keys.length - 1]).toBe('naturalness');
    expect(result.criteria.reduce((t, c) => t + c.weight, 0)).toBeCloseTo(1, 10);
    // The per-agent screening column is the same number the ranking used.
    for (const row of result.screening.panel) {
      const m = result.matrix.find((x) => x.agentNumber === row.agentNumber);
      expect(row.humanConfidencePct).toBe(m.criteriaScores.naturalness);
    }
  });

  it('sends the notes directive to the agents, and screening adds no prompt text', async () => {
    callAgentModel.mockClear();
    await postChat({ message: 'notes on centrifugal pumps', mode: 'notes', screen: true });
    const withScreen = callAgentModel.mock.calls[0][0].messages;

    callAgentModel.mockClear();
    await postChat({ message: 'notes on centrifugal pumps', mode: 'notes' });
    const withoutScreen = callAgentModel.mock.calls[0][0].messages;

    // Screening is a SCORING concern, not a prompt concern: the text the agents
    // see must be byte-for-byte identical with the toggle on and off.
    expect(withScreen).toEqual(withoutScreen);
    const systems = withScreen.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    expect(systems).toMatch(/notes/i);
    expect(systems).not.toMatch(/naturalness|AI-writing|detector/i);
  });

  it('code + screen composes the same way', async () => {
    const res = await postChat({ message: 'a python function', mode: 'code', language: 'python', screen: true });
    const result = resultOf(await readEvents(res));
    const keys = result.criteria.map((c) => c.key);
    expect(keys).toContain('syntacticBalance');
    expect(keys[keys.length - 1]).toBe('naturalness');
    expect(result.criteria.reduce((t, c) => t + c.weight, 0)).toBeCloseTo(1, 10);
  });
});

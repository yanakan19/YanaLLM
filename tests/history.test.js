// History assembly: the shape every one of the 28 agents sees, and what
// happens at the budget boundary. See docs/MEMORY.md §1-3.
import { describe, it, expect } from 'vitest';
import { buildHistoryContext, buildHistoryContribution, HISTORY_BUDGET_CHARS } from '../server/history.js';
import { assembleCouncilContext, CONTEXT_BUDGET_CHARS } from '../server/contextAssembly.js';

const turn = (n, q, a) => [
  { turn: n, role: 'user', content: q },
  { turn: n, role: 'assistant', content: a },
];

describe('buildHistoryContext', () => {
  it('returns nothing for an empty conversation, so the prompt is unchanged', () => {
    expect(buildHistoryContext([]).extraContext).toBeUndefined();
    expect(buildHistoryContext(undefined).extraContext).toBeUndefined();
  });

  it('renders one canonical transcript, oldest first', () => {
    const { extraContext } = buildHistoryContext([...turn(0, 'first q', 'first a'), ...turn(1, 'second q', 'second a')]);
    expect(extraContext.indexOf('first q')).toBeLessThan(extraContext.indexOf('first a'));
    expect(extraContext.indexOf('first a')).toBeLessThan(extraContext.indexOf('second q'));
  });

  it('NEVER claims an agent wrote a prior answer — the whole point of option (c)', () => {
    const { extraContext } = buildHistoryContext(turn(0, 'q', 'a'));
    // No impersonation…
    expect(extraContext).not.toMatch(/^You said/m);
    // …and the framing says out loud whose answer it was.
    expect(extraContext).toContain('not necessarily yours');
    expect(extraContext).toContain('chosen by an anonymous ranking');
  });

  it('caps a single long message and marks the cut', () => {
    const { extraContext } = buildHistoryContext(turn(0, 'q', 'x'.repeat(5000)), { messageChars: 100 });
    expect(extraContext).toContain('[… turn truncated]');
    expect(extraContext.length).toBeLessThan(1000);
  });

  it('drops the OLDEST turns at the budget boundary and keeps the newest', () => {
    const messages = [];
    for (let i = 0; i < 12; i += 1) messages.push(...turn(i, `question ${i}`, 'answer '.repeat(40) + i));
    const { extraContext, meta } = buildHistoryContext(messages, { budgetChars: 2000 });
    expect(extraContext.length).toBeLessThanOrEqual(2000);
    expect(meta.droppedTurns).toBeGreaterThan(0);
    expect(meta.includedTurns + meta.droppedTurns).toBe(12);
    // Newest present, oldest gone, and the gap admitted.
    expect(extraContext).toContain('question 11');
    expect(extraContext).not.toContain('question 0');
    expect(extraContext).toContain('earlier turns omitted');
  });

  it('keeps at least the newest turn even when it alone exceeds the budget', () => {
    const { extraContext, meta } = buildHistoryContext(turn(0, 'q', 'y'.repeat(9000)), { budgetChars: 500 });
    expect(extraContext.length).toBeLessThanOrEqual(500);
    expect(meta.includedTurns).toBe(1);
  });

  it('honours the hard turn cap even when the characters would fit', () => {
    const messages = [];
    for (let i = 0; i < 30; i += 1) messages.push(...turn(i, `q${i}`, `a${i}`));
    const { meta } = buildHistoryContext(messages, { maxTurns: 5 });
    expect(meta.includedTurns).toBe(5);
    expect(meta.droppedTurns).toBe(25);
  });

  it('records that a file was attached without pretending to replay it', () => {
    const { extraContext } = buildHistoryContext([
      { turn: 0, role: 'user', content: 'summarise this', meta: { attachments: ['spec.pdf'] } },
      { turn: 0, role: 'assistant', content: 'ok' },
    ]);
    expect(extraContext).toContain('spec.pdf');
    expect(extraContext).toContain('no longer available');
  });

  it('drops a turn WHOLE rather than leaving a question with no answer', () => {
    const messages = [];
    for (let i = 0; i < 6; i += 1) messages.push(...turn(i, `question ${i}`, `answer ${i} ` + 'z'.repeat(300)));
    const { extraContext } = buildHistoryContext(messages, { budgetChars: 1500 });
    const questions = (extraContext.match(/question \d/g) ?? []).length;
    const answers = (extraContext.match(/answer \d/g) ?? []).length;
    expect(questions).toBe(answers);
  });
});

describe('the shared context budget', () => {
  const bigAttachment = 'A'.repeat(30_000);
  const history = buildHistoryContribution(
    Array.from({ length: 10 }, (_, i) => turn(i, `q${i} ${'h'.repeat(400)}`, `a${i} ${'h'.repeat(400)}`)).flat(),
  );

  it('gives history its OWN budget: a huge attachment cannot erase memory', () => {
    const out = assembleCouncilContext([history.contribution, { source: 'attachments', extraContext: bigAttachment }], {
      reservedBudgets: { history: HISTORY_BUDGET_CHARS },
    });
    const sections = Object.fromEntries(out.budget.sources.map((s) => [s.source, s]));
    expect(sections.history.includedChars).toBe(history.contribution.extraContext.length);
    expect(sections.history.reserved).toBe(true);
    // …and the attachment still gets the WHOLE shared pool, not a half share.
    expect(sections.attachments.includedChars).toBe(CONTEXT_BUDGET_CHARS);
  });

  it('and memory cannot erase the attachment either', () => {
    const out = assembleCouncilContext(
      [
        history.contribution,
        { source: 'attachments', extraContext: bigAttachment },
        { source: 'web', extraContext: 'W'.repeat(30_000) },
      ],
      { reservedBudgets: { history: HISTORY_BUDGET_CHARS } },
    );
    const sections = Object.fromEntries(out.budget.sources.map((s) => [s.source, s]));
    // The two shared sources still split the shared pool between themselves,
    // exactly as they did before memory existed.
    expect(sections.attachments.includedChars + sections.web.includedChars).toBe(CONTEXT_BUDGET_CHARS);
  });

  it('truncates history against its own allowance, not the shared one', () => {
    const out = assembleCouncilContext([{ source: 'history', extraContext: 'H'.repeat(20_000) }], {
      reservedBudgets: { history: 6000 },
    });
    expect(out.budget.sources[0].includedChars).toBe(6000);
    expect(out.budget.sources[0].truncated).toBe(true);
  });

  it('places history after the mode directive and before the material', () => {
    const out = assembleCouncilContext(
      [
        { source: 'code', extraContext: 'CODE' },
        { source: 'history', extraContext: 'HISTORY' },
        { source: 'attachments', extraContext: 'FILES' },
        { source: 'web', extraContext: 'WEB' },
      ],
      { reservedBudgets: { history: 100 } },
    );
    expect(out.extraContext).toBe('CODE\n\nHISTORY\n\nFILES\n\nWEB');
  });

  it('behaves exactly as before when no source is reserved', () => {
    const withOption = assembleCouncilContext([{ source: 'web', extraContext: 'W' }], { reservedBudgets: {} });
    const without = assembleCouncilContext([{ source: 'web', extraContext: 'W' }]);
    expect(withOption).toEqual(without);
  });
});

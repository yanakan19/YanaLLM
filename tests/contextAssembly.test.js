import { describe, it, expect } from 'vitest';
import {
  assembleCouncilContext,
  allocateContextBudget,
  SOURCE_PRIORITY,
  CONTEXT_BUDGET_CHARS,
} from '../server/contextAssembly.js';

const ctx = (source, extraContext, systemPrompt) => ({ source, extraContext, systemPrompt });

describe('assembleCouncilContext — composition', () => {
  it('returns undefined for both when nothing contributes', () => {
    const out = assembleCouncilContext([]);
    expect(out.systemPrompt).toBeUndefined();
    expect(out.extraContext).toBeUndefined();
    expect(out.budget.sources).toEqual([]);
  });

  it('ignores falsy entries so callers can pass `cond && {...}` inline', () => {
    const out = assembleCouncilContext([false, null, undefined, ctx('web', 'W')]);
    expect(out.extraContext).toBe('W');
  });

  it('ignores a contribution that carries neither prompt nor context', () => {
    expect(assembleCouncilContext([{ source: 'code' }]).extraContext).toBeUndefined();
  });

  it('passes a single contribution through untouched', () => {
    const out = assembleCouncilContext([ctx('attachments', 'FILE TEXT', 'Cite the file.')]);
    expect(out.extraContext).toBe('FILE TEXT');
    expect(out.systemPrompt).toBe('Cite the file.');
    expect(out.budget.truncated).toBe(false);
  });

  // The whole point of this module: none of these may overwrite the others.
  it('COMBINES every contribution rather than letting the last writer win', () => {
    const out = assembleCouncilContext([
      ctx('web', 'WEB', 'Cite sources.'),
      ctx('code', 'CODE', 'Write code.'),
      ctx('workspace', 'WS', 'Use the workspace.'),
      ctx('attachments', 'FILES', 'Read the files.'),
    ]);
    for (const fragment of ['WEB', 'CODE', 'WS', 'FILES']) {
      expect(out.extraContext).toContain(fragment);
    }
    for (const fragment of ['Cite sources.', 'Write code.', 'Use the workspace.', 'Read the files.']) {
      expect(out.systemPrompt).toContain(fragment);
    }
  });

  it('emits sections in the documented priority order, not call order', () => {
    const out = assembleCouncilContext([
      ctx('web', 'WEB'),
      ctx('attachments', 'FILES'),
      ctx('code', 'CODE'),
      ctx('workspace', 'WS'),
    ]);
    expect(out.budget.sources.map((s) => s.source)).toEqual(SOURCE_PRIORITY);
    expect(out.extraContext).toBe('CODE\n\nFILES\n\nWS\n\nWEB');
    expect(out.systemPrompt).toBeUndefined();
  });

  it('keeps an unknown source, ordered last', () => {
    const out = assembleCouncilContext([ctx('mystery', 'M'), ctx('code', 'C')]);
    expect(out.budget.sources.map((s) => s.source)).toEqual(['code', 'mystery']);
  });

  it('joins system prompts in priority order', () => {
    const out = assembleCouncilContext([ctx('web', 'w', 'SECOND'), ctx('code', 'c', 'FIRST')]);
    expect(out.systemPrompt).toBe('FIRST\n\nSECOND');
  });

  it('reports a real accounting of what went in', () => {
    const out = assembleCouncilContext([ctx('code', 'abc'), ctx('web', 'defgh')]);
    expect(out.budget.totalChars).toBe(8);
    expect(out.budget.includedChars).toBe(8);
    expect(out.budget.sources).toEqual([
      { source: 'code', chars: 3, includedChars: 3, truncated: false },
      { source: 'web', chars: 5, includedChars: 5, truncated: false },
    ]);
  });
});

describe('assembleCouncilContext — budget arbitration', () => {
  it('leaves everything intact when the total fits', () => {
    const out = assembleCouncilContext([ctx('code', 'a'.repeat(100)), ctx('web', 'b'.repeat(100))], {
      budgetChars: 1000,
    });
    expect(out.budget.truncated).toBe(false);
    expect(out.budget.includedChars).toBe(200);
  });

  it('never exceeds the budget in total', () => {
    const out = assembleCouncilContext(
      [ctx('code', 'a'.repeat(900)), ctx('attachments', 'b'.repeat(900)), ctx('web', 'c'.repeat(900))],
      { budgetChars: 600 },
    );
    expect(out.budget.includedChars).toBeLessThanOrEqual(600);
    expect(out.budget.truncated).toBe(true);
  });

  // A big source must not starve a small one out of the prompt entirely —
  // that is exactly the silent-data-loss failure this module exists to stop.
  it('gives a small source its whole share even next to a huge one', () => {
    const out = assembleCouncilContext([ctx('web', 'w'.repeat(10_000)), ctx('code', 'SHORT')], {
      budgetChars: 1000,
    });
    const code = out.budget.sources.find((s) => s.source === 'code');
    expect(code).toEqual({ source: 'code', chars: 5, includedChars: 5, truncated: false });
    expect(out.extraContext).toContain('SHORT');
  });

  it('redistributes the unused remainder to the higher-priority claimant', () => {
    // fair share is 500 each; code wants 5, so 995 spare goes to attachments
    // (priority 2) before web (priority 4).
    const out = assembleCouncilContext(
      [ctx('code', 'SHORT'), ctx('attachments', 'a'.repeat(5000)), ctx('web', 'w'.repeat(5000))],
      { budgetChars: 1500 },
    );
    const by = Object.fromEntries(out.budget.sources.map((s) => [s.source, s.includedChars]));
    expect(by.code).toBe(5);
    expect(by.attachments).toBeGreaterThan(by.web);
    expect(by.code + by.attachments + by.web).toBeLessThanOrEqual(1500);
  });

  it('marks a truncated section in the text so the model is not misled', () => {
    const out = assembleCouncilContext([ctx('web', 'w'.repeat(5000))], { budgetChars: 500 });
    expect(out.extraContext).toContain('truncated');
    expect(out.extraContext.length).toBeLessThanOrEqual(500);
  });

  it('says a section was omitted rather than emitting a lone truncation marker', () => {
    const out = assembleCouncilContext(
      [ctx('code', 'c'.repeat(200)), ctx('attachments', 'a'.repeat(200)), ctx('web', 'w'.repeat(200))],
      { budgetChars: 30 },
    );
    expect(out.extraContext).toMatch(/omitted/);
  });

  it('defaults to a budget generous enough for the real per-feature caps', () => {
    expect(CONTEXT_BUDGET_CHARS).toBeGreaterThanOrEqual(12_000);
  });
});

describe('allocateContextBudget', () => {
  it('returns nothing when no source is active', () => {
    expect(allocateContextBudget([])).toEqual({});
    expect(allocateContextBudget([false, null, undefined])).toEqual({});
  });

  it('splits the budget evenly between the active sources', () => {
    const one = allocateContextBudget(['attachments'], { budgetChars: 24_000 });
    const two = allocateContextBudget(['attachments', 'web'], { budgetChars: 24_000 });
    expect(two.attachments).toBeLessThan(one.attachments);
    expect(two.attachments).toBe(two.web);
  });

  // The reason this function exists: a source handed the whole budget for its
  // TEXT still has headers to add, and would then be truncated a second time —
  // destroying its own, more informative truncation marker.
  it('leaves each source headroom for its own framing', () => {
    const share = allocateContextBudget(['attachments'], { budgetChars: 24_000 }).attachments;
    expect(share).toBeLessThan(24_000);
    const built = 'x'.repeat(share) + 'HEADER'.repeat(100);
    expect(assembleCouncilContext([ctx('attachments', built)], { budgetChars: 24_000 }).budget.truncated).toBe(false);
  });

  it('de-duplicates and ignores falsy entries', () => {
    expect(Object.keys(allocateContextBudget(['web', 'web', false]))).toEqual(['web']);
  });

  it('never allocates a share so small it is useless', () => {
    const shares = allocateContextBudget(['a', 'b', 'c', 'd'], { budgetChars: 100 });
    for (const v of Object.values(shares)) expect(v).toBeGreaterThanOrEqual(500);
  });
});

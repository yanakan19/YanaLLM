import { describe, it, expect } from 'vitest';
import {
  buildRewriteSystemPrompt,
  buildRewriteQuestion,
  buildRewriteContribution,
  resolveRewriteSource,
  MAX_REWRITE_CHARS,
} from '../server/rewriteMode.js';
import { assembleCouncilContext } from '../server/contextAssembly.js';

describe('resolveRewriteSource', () => {
  it('uses the message when nothing is attached', () => {
    const s = resolveRewriteSource({ message: '  some prose  ' });
    expect(s).toEqual({ text: 'some prose', origin: 'message', names: [], truncated: false, chars: 10 });
  });

  it('prefers attached files, and names them', () => {
    const s = resolveRewriteSource({
      message: 'keep it under 300 words',
      attachedFiles: [
        { name: 'draft.docx', text: 'first half' },
        { name: 'notes.txt', text: 'second half' },
      ],
    });
    expect(s.origin).toBe('attachments');
    expect(s.text).toBe('first half\n\nsecond half');
    expect(s.names).toEqual(['draft.docx', 'notes.txt']);
  });

  it('ignores empty attachments and falls back to the message', () => {
    const s = resolveRewriteSource({ message: 'prose', attachedFiles: [{ name: 'x', text: '   ' }] });
    expect(s.origin).toBe('message');
  });

  it('truncates at MAX_REWRITE_CHARS and says so', () => {
    const long = 'x'.repeat(MAX_REWRITE_CHARS + 500);
    const s = resolveRewriteSource({ message: long });
    expect(s.truncated).toBe(true);
    expect(s.text).toHaveLength(MAX_REWRITE_CHARS);
    expect(s.chars).toBe(long.length);
  });

  it('handles a missing message without throwing', () => {
    expect(resolveRewriteSource({}).text).toBe('');
  });
});

describe('buildRewriteQuestion', () => {
  it('wraps the message plainly when the message IS the source', () => {
    const s = resolveRewriteSource({ message: 'the prose' });
    expect(buildRewriteQuestion(s, 'the prose')).toBe('Rewrite the following text.\n\n---\nthe prose\n---');
  });

  it('carries the message through as an instruction when the source is a file', () => {
    const s = resolveRewriteSource({ message: 'under 300 words', attachedFiles: [{ name: 'a', text: 'body' }] });
    const q = buildRewriteQuestion(s, 'under 300 words');
    expect(q).toContain('Additional instruction from the author: under 300 words');
    expect(q).toContain('body');
  });

  it('omits the instruction line when there was no message', () => {
    const s = resolveRewriteSource({ message: '', attachedFiles: [{ name: 'a', text: 'body' }] });
    expect(buildRewriteQuestion(s, '')).not.toContain('Additional instruction');
  });
});

describe('buildRewriteSystemPrompt', () => {
  const prompt = buildRewriteSystemPrompt();

  it('is stable — nothing per-request leaks into it', () => {
    expect(buildRewriteSystemPrompt()).toBe(prompt);
  });

  it('forbids inventing or dropping facts', () => {
    expect(prompt).toMatch(/Do not add any\. Do not remove any\./);
    expect(prompt).toMatch(/do NOT invent specifics/);
  });

  it('names the tells it is removing, so the instruction is checkable', () => {
    for (const tell of ['delve', 'tapestry', 'It is important to note', 'not only X but also Y']) {
      expect(prompt).toContain(tell);
    }
  });

  it('asks for the rewritten text alone', () => {
    expect(prompt).toMatch(/Output the rewritten text and nothing else/);
  });
});

describe('buildRewriteContribution', () => {
  it('is a contextAssembly contribution, not a spread into runCouncil', () => {
    const c = buildRewriteContribution();
    expect(c.source).toBe('rewrite');
    expect(c.systemPrompt).toBe(buildRewriteSystemPrompt());
    // No extraContext: the source text travels in the user turn instead, so
    // this contribution never competes for the shared context budget.
    expect(c.extraContext).toBeUndefined();
  });

  it('composes with the other sources instead of clobbering them', () => {
    const out = assembleCouncilContext([
      buildRewriteContribution(),
      { source: 'workspace', systemPrompt: 'Use the workspace.', extraContext: 'WS' },
      { source: 'attachments', extraContext: 'FILES' },
    ]);
    expect(out.systemPrompt).toContain('You are a line editor.');
    expect(out.systemPrompt).toContain('Use the workspace.');
    expect(out.extraContext).toBe('FILES\n\nWS');
    // Nothing of the rewrite's is budgeted, so nothing of it can be truncated.
    expect(out.budget.sources.map((s) => s.source)).not.toContain('rewrite');
  });
});

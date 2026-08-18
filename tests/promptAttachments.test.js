import { describe, it, expect } from 'vitest';
import {
  buildAttachmentContext,
  allocateBudget,
  MAX_ATTACHMENT_PROMPT_CHARS,
  MIN_ATTACHMENT_SHARE_CHARS,
} from '../server/promptAttachments.js';

const file = (name, text, fence = 'text') => ({ name, text, fence, kind: 'text' });

describe('allocateBudget', () => {
  it('gives every file what it asks for when the budget is ample', () => {
    expect(allocateBudget([100, 200, 300], 10_000)).toEqual([100, 200, 300]);
  });

  it('splits evenly when every file wants more than its share', () => {
    expect(allocateBudget([1000, 1000, 1000], 300)).toEqual([100, 100, 100]);
  });

  it('hands a small file its full length and gives the surplus to the big one', () => {
    // Equal shares would be 500 each; the 10-char file releases 490 of that.
    expect(allocateBudget([10, 990], 1000)).toEqual([10, 990]);
  });

  it('redistributes across several rounds', () => {
    // Shares of 250; two files are under, releasing to the remaining two.
    const allowances = allocateBudget([10, 20, 5000, 5000], 1000);
    expect(allowances[0]).toBe(10);
    expect(allowances[1]).toBe(20);
    expect(allowances[2]).toBe(allowances[3]);
    expect(allowances.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1000);
  });

  it('never allocates more than the budget', () => {
    for (const lengths of [[1], [50_000], [1, 1, 99_999], [3000, 3000, 3000, 3000, 3000]]) {
      expect(allocateBudget(lengths, 24_000).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(24_000);
    }
  });

  it('handles no files at all', () => {
    expect(allocateBudget([], 1000)).toEqual([]);
  });
});

describe('buildAttachmentContext — no attachments', () => {
  it('produces no context, so runCouncil gets no extra system message', () => {
    const result = buildAttachmentContext([]);
    expect(result.context).toBeNull();
    expect(result.files).toEqual([]);
    expect(result.truncated).toBe(false);
  });
});

describe('buildAttachmentContext — assembly', () => {
  it('labels each file and fences its content with the right language hint', () => {
    const { context } = buildAttachmentContext([
      file('rows.csv', 'name,price\nAventus,240', 'csv'),
      file('main.py', 'print("hi")', 'python'),
    ]);

    expect(context).toContain('### Attached file 1 of 2: rows.csv');
    expect(context).toContain('```csv\nname,price\nAventus,240\n```');
    expect(context).toContain('### Attached file 2 of 2: main.py');
    expect(context).toContain('```python\nprint("hi")\n```');
  });

  it('tells the model the files are the primary source', () => {
    const { context } = buildAttachmentContext([file('a.txt', 'body')]);
    expect(context).toMatch(/attached 1 file/);
    expect(context).toMatch(/primary source/);
  });

  it('lengthens the fence so markdown containing ``` cannot break out', () => {
    const { context } = buildAttachmentContext([
      file('readme.md', 'Example:\n\n```js\nconst x = 1;\n```\n', 'markdown'),
    ]);
    // The inner ``` must not be able to close the block that wraps it.
    expect(context).toContain('````markdown');
    expect(context.trimEnd().endsWith('````')).toBe(true);
  });

  it('reports per-file character counts', () => {
    const result = buildAttachmentContext([file('a.txt', 'x'.repeat(30)), file('b.txt', 'y'.repeat(70))]);
    expect(result.files).toEqual([
      { name: 'a.txt', kind: 'text', chars: 30, includedChars: 30, truncated: false },
      { name: 'b.txt', kind: 'text', chars: 70, includedChars: 70, truncated: false },
    ]);
    expect(result.totalChars).toBe(100);
    expect(result.includedChars).toBe(100);
  });
});

describe('buildAttachmentContext — budget and truncation', () => {
  it('leaves a file that fits entirely alone', () => {
    const result = buildAttachmentContext([file('a.txt', 'short')], { budgetChars: 1000 });
    expect(result.truncated).toBe(false);
    expect(result.context).not.toContain('[truncated');
  });

  it('truncates an oversized file and marks the cut explicitly', () => {
    const result = buildAttachmentContext([file('big.txt', 'x'.repeat(5000))], { budgetChars: 1000 });

    expect(result.truncated).toBe(true);
    expect(result.files[0]).toMatchObject({ chars: 5000, includedChars: 1000, truncated: true });
    expect(result.context).toContain('[truncated: showing the first 1000 of 5000 characters of this file]');
    expect(result.context).toContain('x'.repeat(1000));
    expect(result.context).not.toContain('x'.repeat(1001));
  });

  it('warns the model in the header when anything was cut', () => {
    const { context } = buildAttachmentContext([file('big.txt', 'x'.repeat(5000))], { budgetChars: 1000 });
    expect(context).toContain('[truncated] marker');
  });

  it('says nothing about truncation when nothing was cut', () => {
    const { context } = buildAttachmentContext([file('a.txt', 'tiny')], { budgetChars: 1000 });
    expect(context).not.toContain('[truncated] marker');
  });

  it('protects a small file from being crowded out by a large one', () => {
    const result = buildAttachmentContext([file('small.txt', 'x'.repeat(50)), file('huge.txt', 'y'.repeat(100_000))], {
      budgetChars: 2000,
    });

    expect(result.files[0]).toMatchObject({ includedChars: 50, truncated: false });
    expect(result.files[1].truncated).toBe(true);
    expect(result.files[1].includedChars).toBe(1950);
  });

  it('keeps the total inside the budget for a full batch of oversized files', () => {
    const files = [1, 2, 3, 4, 5].map((n) => file(`f${n}.txt`, 'z'.repeat(50_000)));
    const result = buildAttachmentContext(files, { budgetChars: 24_000 });

    expect(result.includedChars).toBeLessThanOrEqual(24_000);
    expect(result.files.every((f) => f.truncated)).toBe(true);
    // Even shares, since every file wants far more than its slice.
    expect(new Set(result.files.map((f) => f.includedChars)).size).toBe(1);
  });

  it('gives a starved file a readable minimum excerpt rather than a fragment', () => {
    const files = [1, 2, 3].map((n) => file(`f${n}.txt`, 'q'.repeat(10_000)));
    const result = buildAttachmentContext(files, { budgetChars: 30 });

    for (const f of result.files) {
      expect(f.includedChars).toBe(MIN_ATTACHMENT_SHARE_CHARS);
      expect(f.truncated).toBe(true);
    }
  });

  it('does not pad a file that is shorter than the minimum share', () => {
    const result = buildAttachmentContext([file('a.txt', 'hi'), file('b.txt', 'x'.repeat(9999))], { budgetChars: 10 });
    expect(result.files[0]).toMatchObject({ includedChars: 2, truncated: false });
  });

  it('defaults to MAX_ATTACHMENT_PROMPT_CHARS and reports the budget it used', () => {
    const result = buildAttachmentContext([file('a.txt', 'x')]);
    expect(result.budgetChars).toBe(MAX_ATTACHMENT_PROMPT_CHARS);
    expect(MAX_ATTACHMENT_PROMPT_CHARS).toBe(24_000);
  });
});

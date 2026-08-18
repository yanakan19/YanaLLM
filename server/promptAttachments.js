// Inlines extracted file text into the council prompt, under a hard budget.
//
// Why a budget at all: runCouncil fans ONE prompt out to up to 28 free-tier
// models in parallel. A 200k-character PDF is therefore not one big request,
// it is 28 of them, and the smallest models in the panel have context
// windows an order of magnitude below that — they would reject the call
// outright, so an unbudgeted attachment silently shrinks the council to
// whichever few models happen to be roomy. Truncating instead keeps every
// agent in the panel, and the marker below plus the `attachments` SSE event
// mean the user is told rather than quietly served a partial answer.

/**
 * Total characters of attachment content allowed into one prompt, across all
 * files. Sized to sit comfortably inside a ~8k-token context once the
 * question, system prompt and the model's own answer are accounted for.
 */
export const MAX_ATTACHMENT_PROMPT_CHARS = Number(process.env.MAX_ATTACHMENT_PROMPT_CHARS) || 24_000;

/**
 * No file gets a share smaller than this; below it an excerpt says nothing
 * and the block is just noise the model has to read past.
 *
 * This floor wins over the budget, so `includedChars` can exceed
 * `budgetChars` by at most MIN_ATTACHMENT_SHARE_CHARS × file count — bounded
 * at 2500 characters by MAX_UPLOAD_FILES, and unreachable at the default
 * budget, where an equal share is already ~4800.
 */
export const MIN_ATTACHMENT_SHARE_CHARS = 500;

const TRUNCATION_MARKER = (shown, total) =>
  `\n\n[truncated: showing the first ${shown} of ${total} characters of this file]`;

/**
 * Splits `budget` between files so that small files are never cut to make
 * room for a large one.
 *
 * Equal shares, then repeated redistribution: every file that needs less
 * than its share hands the remainder back, and the surplus is re-split among
 * the files still over budget. Repeats until nothing more is released, which
 * is at most one pass per file.
 *
 * @param {number[]} lengths character length of each file's text
 * @param {number} budget total characters available
 * @returns {number[]} the allowance for each file, same order
 */
export function allocateBudget(lengths, budget) {
  const allowances = new Array(lengths.length).fill(0);
  let remaining = budget;
  let open = lengths.map((_, i) => i);

  while (open.length > 0 && remaining > 0) {
    const share = Math.floor(remaining / open.length);
    if (share <= 0) break;

    const satisfied = open.filter((i) => lengths[i] <= share);
    if (satisfied.length === 0) {
      // Everyone left wants more than an equal share, so equal shares it is.
      for (const i of open) allowances[i] = share;
      remaining -= share * open.length;
      open = [];
      break;
    }
    for (const i of satisfied) {
      allowances[i] = lengths[i];
      remaining -= lengths[i];
    }
    open = open.filter((i) => lengths[i] > share);
  }

  return allowances;
}

/**
 * Picks a fence long enough that nothing inside the content can close it.
 * File contents routinely contain ``` (any markdown upload does), and a
 * short fence would let the file break out of its own block and mangle the
 * prompt structure the model is being asked to reason about.
 */
function fenceFor(content) {
  let longest = 0;
  for (const run of content.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * Builds the system-message text that carries the attachments.
 *
 * @param {Array<{ name: string, kind?: string, fence?: string, text: string }>} files
 * @param {{ budgetChars?: number }} [opts]
 * @returns {{
 *   context: string | null,
 *   files: Array<{ name, kind, chars, includedChars, truncated }>,
 *   totalChars: number,
 *   includedChars: number,
 *   budgetChars: number,
 *   truncated: boolean,
 * }}
 */
export function buildAttachmentContext(files, { budgetChars = MAX_ATTACHMENT_PROMPT_CHARS } = {}) {
  const list = Array.isArray(files) ? files : [];
  if (list.length === 0) {
    return {
      context: null,
      files: [],
      totalChars: 0,
      includedChars: 0,
      budgetChars,
      truncated: false,
    };
  }

  const lengths = list.map((f) => f.text.length);
  const allowances = allocateBudget(lengths, budgetChars);

  const blocks = [];
  const summaries = [];
  let includedChars = 0;

  list.forEach((file, i) => {
    const full = file.text;
    // A file allocated less than the floor is better represented by a
    // readable opening excerpt than by a sentence and a half.
    const allowance = Math.min(full.length, Math.max(allowances[i], Math.min(MIN_ATTACHMENT_SHARE_CHARS, full.length)));
    const truncated = allowance < full.length;
    const body = truncated ? full.slice(0, allowance) + TRUNCATION_MARKER(allowance, full.length) : full;
    const fence = fenceFor(body);

    includedChars += allowance;
    summaries.push({
      name: file.name,
      kind: file.kind ?? 'text',
      chars: full.length,
      includedChars: allowance,
      truncated,
    });
    blocks.push(
      `### Attached file ${i + 1} of ${list.length}: ${file.name}\n` +
        `${fence}${file.fence ?? 'text'}\n${body}\n${fence}`,
    );
  });

  const anyTruncated = summaries.some((s) => s.truncated);
  const header =
    `The user attached ${list.length} file${list.length === 1 ? '' : 's'} to this question. ` +
    'Their extracted text follows, each in its own fenced block. Use them as the ' +
    'primary source when answering, and quote from them rather than guessing.' +
    (anyTruncated
      ? ' One or more files were truncated to fit the prompt; where a block ends in a ' +
        '[truncated] marker, say so if the missing part would change your answer.'
      : '');

  return {
    context: `${header}\n\n${blocks.join('\n\n')}`,
    files: summaries,
    totalChars: lengths.reduce((a, b) => a + b, 0),
    includedChars,
    budgetChars,
    truncated: anyTruncated,
  };
}

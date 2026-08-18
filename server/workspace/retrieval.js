// Retrieval + context assembly.
//
// Scoring is BM25 over the chunk inverted index, with two additions that matter
// a lot for code and cost nothing:
//
//   1. PATH BOOST. A question like "how does rate limiting work" should surface
//      server/rateLimit.js even if the phrase "rate limit" never appears in a
//      comment inside it. Filenames in a repo are the most reliable topic
//      labels available, so a query token matching the path is worth a fixed
//      bonus on every chunk of that file.
//   2. COVERAGE BONUS. A chunk that hits THREE distinct query terms is far more
//      likely to be the right one than a chunk that hits one term nine times.
//      Raw BM25 already damps repetition; this pushes further in the same
//      direction, because the failure mode we actually see is a chunk winning
//      on one very common identifier.
//
// After scoring, chunks are grouped back into files: answers cite paths, and
// handing the panel three scattered 60-line windows of one file reads worse
// than handing it the file's best contiguous region.

const K1 = 1.2; // term-frequency saturation
const B = 0.75; // length normalisation
const PATH_MATCH_BONUS = 2.5;
const COVERAGE_WEIGHT = 0.6;

export const RETRIEVAL_DEFAULTS = Object.freeze({
  topK: Number(process.env.WORKSPACE_TOP_K) || 6,
  maxChunksPerFile: 3,
  contextChars: Number(process.env.WORKSPACE_CONTEXT_CHARS) || 12_000,
});

/**
 * Scores every chunk that contains at least one query token.
 * Returns chunk hits sorted by descending score.
 */
export function scoreChunks(index, tokens) {
  if (tokens.length === 0) return [];
  const totalChunks = index.chunks.length;
  if (totalChunks === 0) return [];

  const scores = new Map(); // chunkId -> { score, matched:Set }

  for (const token of tokens) {
    const posting = index.postings.get(token);
    if (posting && posting.size > 0) {
      // Standard BM25 idf. Rare terms dominate, which is exactly right: a
      // question's distinctive word should decide the ranking, not its glue.
      const df = posting.size;
      const idf = Math.log(1 + (totalChunks - df + 0.5) / (df + 0.5));
      for (const [chunkId, tf] of posting) {
        const chunk = index.chunks[chunkId];
        const norm = 1 - B + B * (chunk.tokenCount / (index.avgChunkTokens || 1));
        const contribution = idf * ((tf * (K1 + 1)) / (tf + K1 * norm));
        const entry = scores.get(chunkId) ?? { score: 0, matched: new Set() };
        entry.score += contribution;
        entry.matched.add(token);
        scores.set(chunkId, entry);
      }
    }

    const pathHits = index.pathPostings.get(token);
    if (pathHits) {
      for (let chunkId = 0; chunkId < totalChunks; chunkId += 1) {
        if (!pathHits.has(index.chunks[chunkId].path)) continue;
        const entry = scores.get(chunkId) ?? { score: 0, matched: new Set() };
        entry.score += PATH_MATCH_BONUS;
        entry.matched.add(token);
        scores.set(chunkId, entry);
      }
    }
  }

  const hits = [];
  for (const [chunkId, { score, matched }] of scores) {
    const coverage = matched.size / tokens.length;
    hits.push({
      chunkId,
      chunk: index.chunks[chunkId],
      matchedTerms: [...matched],
      score: score * (1 + COVERAGE_WEIGHT * coverage),
    });
  }
  hits.sort((a, b) => b.score - a.score || a.chunkId - b.chunkId);
  return hits;
}

/**
 * Groups chunk hits into per-file results, keeping each file's best chunks in
 * source order. `topK` counts FILES, not chunks — the budget and the status
 * line ("Reading 6 files…") are both about files.
 */
export function retrieve(index, tokens, options = {}) {
  const opts = { ...RETRIEVAL_DEFAULTS, ...options };
  const hits = scoreChunks(index, tokens);

  const byFile = new Map();
  for (const hit of hits) {
    const p = hit.chunk.path;
    if (!byFile.has(p)) byFile.set(p, { path: p, language: hit.chunk.language, score: 0, chunks: [] });
    const file = byFile.get(p);
    file.score += hit.score;
    if (file.chunks.length < opts.maxChunksPerFile) file.chunks.push(hit);
  }

  const files = [...byFile.values()].sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1));
  for (const file of files) file.chunks.sort((a, b) => a.chunk.startLine - b.chunk.startLine);
  return { files: files.slice(0, opts.topK), totalMatchingFiles: files.length };
}

function block(chunk, body, truncatedLines) {
  const marker = truncatedLines > 0 ? `\n… [truncated: ${truncatedLines} more line(s) of this excerpt omitted]` : '';
  return [
    `=== FILE: ${chunk.path} (lines ${chunk.startLine}-${chunk.endLine}, ${chunk.language}) ===`,
    body + marker,
    `=== END ${chunk.path} ===`,
  ].join('\n');
}

/**
 * Assembles retrieved chunks into the labelled block format the council sees.
 *
 * The budget is a HARD character cap enforced while building, not a trim
 * afterwards — a fan-out to 28 models multiplies every context character by 28,
 * so an over-budget prompt is 28 over-budget prompts. Every omission is visible
 * in the output: a partially included excerpt says how many lines were cut, and
 * the footer says how many whole files never made it in. A model that cannot
 * see what it is missing will confidently answer from the fragment it got.
 */
export function assembleContext(index, retrieved, options = {}) {
  const opts = { ...RETRIEVAL_DEFAULTS, ...options };
  const budgetChars = opts.contextChars;
  const parts = [];
  const usedFiles = [];
  let truncated = false;

  // Everything that will end up in the returned string is charged against the
  // budget BEFORE any excerpt is placed — the explanatory header, and a
  // reservation for the footer that may be needed. Counting only the excerpts
  // and then appending decorations is how a "strict" budget quietly overshoots
  // by more than half its own size.
  const HEADER =
    'The following excerpts were retrieved from the workspace by keyword match. They are excerpts, not whole files — line numbers are given so you can say exactly what you read.\n\n';
  const FOOTER_RESERVE = 110;
  let used = HEADER.length + FOOTER_RESERVE;

  // The cap is measured on the FULLY RENDERED block — labels, truncation
  // marker and all.
  const fits = (rendered) => used + rendered.length + 2 <= budgetChars;

  let budgetExhausted = false;

  for (const file of retrieved.files) {
    if (budgetExhausted) break;
    let includedChunks = 0;

    for (const hit of file.chunks) {
      const { chunk } = hit;
      const whole = block(chunk, chunk.text, 0);

      let rendered = null;
      if (fits(whole)) {
        rendered = whole;
      } else {
        // Shrink line by line from the end until the rendered block fits.
        // Cutting on line boundaries is what keeps the "lines N-M" label
        // honest about what the model can actually see.
        const lines = chunk.text.split('\n');
        for (let keep = lines.length - 1; keep >= 1; keep -= 1) {
          const candidate = block(chunk, lines.slice(0, keep).join('\n'), lines.length - keep);
          if (fits(candidate)) {
            rendered = candidate;
            truncated = true;
            break;
          }
        }
      }

      if (rendered === null) {
        // Not even one line fits. Stop taking new excerpts — but DO NOT
        // discard what this file already contributed. Breaking straight out of
        // both loops here skips the usedFiles bookkeeping below, which leaves
        // already-rendered blocks in `parts` belonging to a file nobody
        // recorded — and since empty usedFiles means "return no context at
        // all", the whole context silently came back blank.
        truncated = true;
        budgetExhausted = true;
        break;
      }

      parts.push(rendered);
      used += rendered.length + 2;
      includedChunks += 1;
    }

    if (includedChunks > 0) {
      usedFiles.push({ path: file.path, language: file.language, chunks: includedChunks });
    }
  }

  const hiddenFiles = Math.max(0, retrieved.totalMatchingFiles - usedFiles.length);
  const footer =
    hiddenFiles > 0
      ? `\n\n… [context budget reached: ${hiddenFiles} other matching file(s) in this workspace were not included]`
      : '';
  if (hiddenFiles > 0) truncated = true;

  const text = usedFiles.length === 0 ? '' : HEADER + parts.join('\n\n') + footer;

  return {
    text,
    usedFiles,
    truncated,
    omittedFiles: hiddenFiles,
    chars: text.length,
  };
}

/**
 * The system prompt for a workspace-grounded answer. It is explicit about the
 * two ways this can go wrong — inventing code that is not in the excerpts, and
 * answering as if the excerpts were the whole repo — because both are what a
 * keyword-retrieval context actually produces when the retrieval misses.
 */
export function workspaceSystemPrompt({ name, fileCount }) {
  return [
    `You are answering questions about a code workspace named "${name}" (${fileCount} indexed files).`,
    'Excerpts from that workspace are provided in a separate system message, each labelled with its file path and line range.',
    'Rules:',
    '1. Answer from the provided excerpts. Cite the file path (and line range where useful) for every claim about the code.',
    '2. The excerpts were selected by keyword match and are not the whole repository. If the answer is not in them, say so plainly and name what you would need to see, rather than guessing.',
    '3. Never invent file paths, function names, or code that does not appear in the excerpts.',
    '4. You are reading this code, not running it. Do not claim to have executed, tested, or observed anything.',
    'Be concise and concrete.',
  ].join('\n');
}

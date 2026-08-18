import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  walkTree,
  buildIndex,
  tokenize,
  queryTokens,
  looksBinary,
  hasBinaryExtension,
  languageFor,
  chunkFile,
} from '../server/workspace/indexer.js';
import { parseIgnoreRules, isIgnored } from '../server/workspace/ignore.js';
import { retrieve, scoreChunks, assembleContext } from '../server/workspace/retrieval.js';

// A small but realistic fixture tree: source in a few languages, the noise
// directories a real repo carries, a binary, an oversize file, and a
// .gitignore that hides a build directory and one secret file.
let root;

const FIXTURE = {
  '.gitignore': ['# build output', 'build/', '*.log', 'secrets.txt', '!keep.log'].join('\n'),
  'README.md': '# Fixture Project\n\nA tiny project used to test retrieval.\n',
  'package.json': '{ "name": "fixture", "version": "1.0.0" }',
  'src/rateLimiter.js': [
    'export function createRateLimiter({ windowMs, max }) {',
    '  const buckets = new Map();',
    '  function hit(key) {',
    '    const bucket = buckets.get(key);',
    '    return { allowed: bucket.count <= max };',
    '  }',
    '  return { hit };',
    '}',
  ].join('\n'),
  'src/userRepository.js': [
    'export async function getUserById(id) {',
    '  const row = await db.query("select * from users where id = $1", [id]);',
    '  return row ?? null;',
    '}',
    'export async function deleteUser(id) {',
    '  await db.query("delete from users where id = $1", [id]);',
    '}',
  ].join('\n'),
  'src/payments/stripeCheckout.js': [
    'export async function createCheckoutSession(cart) {',
    '  const total = cart.items.reduce((s, i) => s + i.price, 0);',
    '  return stripe.checkout.sessions.create({ amount: total });',
    '}',
  ].join('\n'),
  'docs/architecture.md': 'The payments module talks to Stripe. The user repository talks to Postgres.\n',
  'build/generated.js': 'export const GENERATED = true;',
  'debug.log': 'noise noise noise',
  'keep.log': 'this one is un-ignored by a negation rule',
  'secrets.txt': 'API_KEY=hunter2',
  'node_modules/left-pad/index.js': 'module.exports = function leftPad() {};',
  '.git/config': '[core]\n  bare = false',
  'assets/logo.png': null, // written as binary bytes below
  'data/blob.dat': null, // no binary extension — must be caught by the NUL sniff
  'huge.txt': null, // over the per-file cap
};

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'yanallm-fixture-'));
  for (const [rel, content] of Object.entries(FIXTURE)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    if (content !== null) {
      await writeFile(abs, content);
    }
  }
  await writeFile(path.join(root, 'assets/logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  await writeFile(path.join(root, 'data/blob.dat'), Buffer.from([0x41, 0x42, 0x00, 0x43, 0x44]));
  await writeFile(path.join(root, 'huge.txt'), 'x'.repeat(400 * 1024));
  await symlink(root, path.join(root, 'self-link')).catch(() => {});
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('walkTree — exclusion and binary filtering', () => {
  let walked;
  beforeAll(async () => {
    walked = await walkTree(root, { maxFileBytes: 256 * 1024 });
  });

  const paths = () => walked.files.map((f) => f.path);

  it('indexes real source files', () => {
    expect(paths()).toContain('src/rateLimiter.js');
    expect(paths()).toContain('src/userRepository.js');
    expect(paths()).toContain('src/payments/stripeCheckout.js');
    expect(paths()).toContain('README.md');
    expect(paths()).toContain('docs/architecture.md');
  });

  it('excludes node_modules and .git without needing a .gitignore rule', () => {
    expect(paths().some((p) => p.startsWith('node_modules/'))).toBe(false);
    expect(paths().some((p) => p.startsWith('.git/'))).toBe(false);
  });

  it('honours .gitignore directory, glob, and literal rules', () => {
    expect(paths().some((p) => p.startsWith('build/'))).toBe(false);
    expect(paths()).not.toContain('debug.log');
    expect(paths()).not.toContain('secrets.txt');
  });

  it('honours a .gitignore negation rule', () => {
    expect(paths()).toContain('keep.log');
  });

  it('excludes files with a binary extension', () => {
    expect(paths()).not.toContain('assets/logo.png');
    expect(walked.skipped.binary).toBeGreaterThan(0);
  });

  it('excludes a binary file that has an innocuous extension, via the NUL sniff', () => {
    // The whole point of the second check: .dat is not on any extension list.
    expect(paths()).not.toContain('data/blob.dat');
  });

  it('excludes a file over the per-file size cap', () => {
    expect(paths()).not.toContain('huge.txt');
    expect(walked.skipped.tooLarge).toBe(1);
  });

  it('never follows a symlink, so a self-referential tree cannot loop forever', () => {
    expect(paths().some((p) => p.startsWith('self-link'))).toBe(false);
  });

  it('assigns a language per file', () => {
    const byPath = Object.fromEntries(walked.files.map((f) => [f.path, f.language]));
    expect(byPath['src/rateLimiter.js']).toBe('javascript');
    expect(byPath['README.md']).toBe('markdown');
    expect(byPath['package.json']).toBe('json');
  });

  it('produces a stable, sorted ordering', async () => {
    const again = await walkTree(root, { maxFileBytes: 256 * 1024 });
    expect(again.files.map((f) => f.path)).toEqual(paths());
  });

  it('stops at the total-bytes budget rather than growing without bound', async () => {
    const tiny = await walkTree(root, { maxTotalBytes: 200 });
    expect(tiny.stats.totalBytes).toBeLessThanOrEqual(200);
    expect(tiny.stats.budgetExhausted).toBe(true);
  });

  it('stops at the file-count cap', async () => {
    const capped = await walkTree(root, { maxFiles: 2 });
    expect(capped.files.length).toBeLessThanOrEqual(2);
  });
});

describe('helpers', () => {
  it('detects binary content by NUL byte', () => {
    expect(looksBinary(Buffer.from([0x41, 0x00, 0x42]))).toBe(true);
    expect(looksBinary(Buffer.from('plain text'))).toBe(false);
  });

  it('knows binary extensions', () => {
    expect(hasBinaryExtension('a/b.PNG')).toBe(true);
    expect(hasBinaryExtension('a/b.js')).toBe(false);
  });

  it('maps extensionless well-known files to a language', () => {
    expect(languageFor('Dockerfile')).toBe('dockerfile');
    expect(languageFor('src/Makefile')).toBe('makefile');
  });

  it('splits camelCase and snake_case identifiers into parts as well as wholes', () => {
    const tokens = tokenize('getUserById user_repository');
    expect(tokens).toContain('getuserbyid');
    expect(tokens).toContain('user');
    expect(tokens).toContain('by');
    expect(tokens).toContain('id');
    expect(tokens).toContain('repository');
  });

  it('drops stopwords from a query but keeps content words', () => {
    const tokens = queryTokens('How does the rate limiter work?');
    expect(tokens).toContain('rate');
    expect(tokens).toContain('limiter');
    expect(tokens).not.toContain('the');
    expect(tokens).not.toContain('how');
  });

  it('chunks a file into line ranges that tile it exactly', () => {
    const file = { path: 'x.js', language: 'javascript', content: Array.from({ length: 25 }, (_, i) => `line ${i}`).join('\n') };
    const chunks = chunkFile(file, 10);
    expect(chunks.map((c) => [c.startLine, c.endLine])).toEqual([[1, 10], [11, 20], [21, 25]]);
  });
});

describe('parseIgnoreRules / isIgnored', () => {
  const rules = parseIgnoreRules(['# comment', '', 'build/', '*.log', '!keep.log', '/root-only.txt', 'nested/**/deep.js'].join('\n'));

  it('ignores a directory pattern and its contents', () => {
    expect(isIgnored('build', rules, { isDir: true })).toBe(true);
    expect(isIgnored('build/out.js', rules)).toBe(true);
  });
  it('ignores a glob and respects a later negation', () => {
    expect(isIgnored('a/b/debug.log', rules)).toBe(true);
    expect(isIgnored('keep.log', rules)).toBe(false);
  });
  it('anchors a leading-slash pattern to the root', () => {
    expect(isIgnored('root-only.txt', rules)).toBe(true);
    expect(isIgnored('sub/root-only.txt', rules)).toBe(false);
  });
  it('supports ** spanning directories', () => {
    expect(isIgnored('nested/a/b/deep.js', rules)).toBe(true);
  });
  it('leaves unmatched files alone', () => {
    expect(isIgnored('src/index.js', rules)).toBe(false);
  });
});

describe('retrieval relevance on the fixture tree', () => {
  let index;
  beforeAll(async () => {
    const { files } = await walkTree(root);
    index = buildIndex(files, { chunkLines: 20 });
  });

  const topPath = (question) => retrieve(index, queryTokens(question), { topK: 3 }).files[0]?.path;

  it('finds the rate limiter for a question about rate limiting', () => {
    expect(topPath('how does rate limiting work')).toBe('src/rateLimiter.js');
  });

  it('finds the user repository for a question about deleting a user', () => {
    expect(topPath('how do I delete a user by id')).toBe('src/userRepository.js');
  });

  it('finds the stripe module for a question about checkout', () => {
    expect(topPath('where is the stripe checkout session created')).toBe('src/payments/stripeCheckout.js');
  });

  it('ranks by relevance, not by file order', () => {
    const results = retrieve(index, queryTokens('stripe checkout cart'), { topK: 5 });
    const paths = results.files.map((f) => f.path);
    expect(paths[0]).toBe('src/payments/stripeCheckout.js');
    expect(paths.indexOf('src/payments/stripeCheckout.js')).toBeLessThan(
      paths.indexOf('src/rateLimiter.js') === -1 ? 99 : paths.indexOf('src/rateLimiter.js'),
    );
  });

  it('matches on the file PATH even when the body never says the word', () => {
    // "architecture" appears only in docs/architecture.md's name.
    const results = retrieve(index, queryTokens('architecture'), { topK: 3 });
    expect(results.files.map((f) => f.path)).toContain('docs/architecture.md');
  });

  it('returns nothing for a question with no matching keywords', () => {
    const results = retrieve(index, queryTokens('quantum chromodynamics lepton'), { topK: 5 });
    expect(results.files).toEqual([]);
  });

  it('returns nothing for an all-stopword question', () => {
    expect(scoreChunks(index, queryTokens('what is the'))).toEqual([]);
  });

  it('reports every matching file, not just the returned page', () => {
    const results = retrieve(index, queryTokens('user'), { topK: 1 });
    expect(results.files.length).toBe(1);
    expect(results.totalMatchingFiles).toBeGreaterThan(1);
  });

  it('caps chunks per file so one huge file cannot crowd out the rest', () => {
    const results = retrieve(index, queryTokens('user id query db'), { topK: 5, maxChunksPerFile: 1 });
    for (const file of results.files) expect(file.chunks.length).toBeLessThanOrEqual(1);
  });
});

describe('assembleContext — budget and truncation markers', () => {
  let index;
  beforeAll(async () => {
    const { files } = await walkTree(root);
    index = buildIndex(files, { chunkLines: 20 });
  });

  it('labels every block with its path and line range', () => {
    const retrieved = retrieve(index, queryTokens('rate limiter'), { topK: 2 });
    const { text } = assembleContext(index, retrieved, { contextChars: 20_000 });
    expect(text).toMatch(/=== FILE: src\/rateLimiter\.js \(lines 1-\d+, javascript\) ===/);
    expect(text).toContain('=== END src/rateLimiter.js ===');
  });

  it('stays strictly within the character budget', () => {
    const retrieved = retrieve(index, queryTokens('user id stripe rate limiter checkout'), { topK: 10 });
    for (const budget of [400, 800, 1500, 3000]) {
      const { text } = assembleContext(index, retrieved, { contextChars: budget });
      // Exact: the header and footer are charged against the budget too.
      expect(text.length).toBeLessThanOrEqual(budget);
    }
  });

  it('marks a partially included excerpt visibly', () => {
    // Budget chosen to land mid-excerpt: enough room for a block header plus a
    // partial body, not enough for the whole chunk.
    const retrieved = retrieve(index, queryTokens('user'), { topK: 5 });
    const result = assembleContext(index, retrieved, { contextChars: 500 });
    expect(result.truncated).toBe(true);
    expect(result.text).toMatch(/…\s*\[truncated: \d+ more line\(s\)/);
  });

  it('says how many whole files were left out', () => {
    const retrieved = retrieve(index, queryTokens('user id stripe rate limiter checkout project'), { topK: 10 });
    const result = assembleContext(index, retrieved, { contextChars: 900 });
    expect(result.omittedFiles).toBeGreaterThan(0);
    expect(result.text).toContain('other matching file(s) in this workspace were not included');
  });

  it('never silently drops content — truncated implies a marker in the text', () => {
    const retrieved = retrieve(index, queryTokens('user stripe rate'), { topK: 10 });
    for (const budget of [500, 900, 2000, 20_000]) {
      const result = assembleContext(index, retrieved, { contextChars: budget });
      if (result.truncated) expect(result.text).toMatch(/…\s*\[/);
    }
  });

  it('keeps the excerpts it already placed when a later chunk does not fit', () => {
    // Regression: an early `break` out of both loops skipped the usedFiles
    // bookkeeping, so blocks already rendered belonged to no recorded file —
    // and because empty usedFiles means "no context", a budget that fit
    // several excerpts still returned a completely empty string.
    const retrieved = retrieve(index, queryTokens('user id db query stripe cart'), { topK: 5, maxChunksPerFile: 3 });
    for (const budget of [500, 700, 1000, 1500, 2500, 4000]) {
      const result = assembleContext(index, retrieved, { contextChars: budget });
      if (result.text.length > 0) {
        expect(result.usedFiles.length).toBeGreaterThan(0);
        // Every rendered block must belong to a file that was reported.
        const reported = new Set(result.usedFiles.map((f) => f.path));
        for (const m of result.text.matchAll(/=== FILE: (\S+) \(/g)) {
          expect(reported.has(m[1])).toBe(true);
        }
      }
    }
  });

  it('returns empty text and no files when nothing matched', () => {
    const retrieved = retrieve(index, queryTokens('zzzz nonexistent'), { topK: 5 });
    const result = assembleContext(index, retrieved, { contextChars: 5000 });
    expect(result.text).toBe('');
    expect(result.usedFiles).toEqual([]);
  });

  it('keeps excerpt line numbering honest when it cuts mid-excerpt', () => {
    const retrieved = retrieve(index, queryTokens('user'), { topK: 1 });
    const result = assembleContext(index, retrieved, { contextChars: 1200 });
    const header = result.text.match(/lines (\d+)-(\d+)/);
    expect(Number(header[1])).toBeLessThanOrEqual(Number(header[2]));
  });
});

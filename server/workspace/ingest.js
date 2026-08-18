import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { validateGitUrl } from './gitUrl.js';
import { extractArchive } from './archive.js';
import { walkTree, buildIndex, estimateIndexBytes } from './indexer.js';

export const CLONE_TIMEOUT_MS = Number(process.env.WORKSPACE_CLONE_TIMEOUT_MS) || 60_000;
export const MAX_UPLOAD_BYTES = Number(process.env.WORKSPACE_MAX_UPLOAD_BYTES) || 32 * 1024 * 1024;

class IngestError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * The argv for a shallow clone. Split out as a pure function so the exact
 * argument list is asserted in tests — the security property here is
 * structural, and a refactor that quietly reintroduces a shell string or drops
 * the `--` separator should fail a test rather than a pen test.
 *
 * Why each flag:
 *   --depth 1              one commit; history is not what we index
 *   --single-branch        don't fetch every ref
 *   --no-tags              tags are pure download cost here
 *   -c protocol.allow=...  even though the URL is validated as https, this
 *                          stops a redirect or a submodule-ish path from
 *                          reaching git's `ext::` transport, which executes a
 *                          shell command by design
 *   -c core.askPass=/...   never prompt for credentials; a private repo must
 *   -c credential.helper=  fail fast instead of hanging the request
 *   --no-recurse-submodules a submodule URL is remote-controlled input that
 *                          never went through validateGitUrl
 *   --                     terminates option parsing; a URL can never be read
 *                          as a flag no matter what precedes it
 */
export function buildCloneArgs(url, destDir) {
  return [
    '-c', 'protocol.allow=never',
    '-c', 'protocol.https.allow=always',
    '-c', 'core.askPass=',
    '-c', 'credential.helper=',
    '-c', 'http.followRedirects=false',
    'clone',
    '--depth', '1',
    '--single-branch',
    '--no-tags',
    '--no-recurse-submodules',
    '--quiet',
    '--', url, destDir,
  ];
}

/**
 * Runs `git clone` with an argv ARRAY and shell:false. This is the load-bearing
 * line of the whole feature: with a shell string, a URL containing `;` or `$()`
 * would be command execution regardless of how good the URL validator is.
 */
export function runGitClone(url, destDir, { timeoutMs = CLONE_TIMEOUT_MS, spawnFn = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnFn('git', buildCloneArgs(url, destDir), {
      shell: false,
      // A minimal environment: git reads a lot of behaviour out of env vars
      // (GIT_SSH_COMMAND, GIT_PROXY_COMMAND, GIT_EXTERNAL_DIFF …), and none of
      // the server's environment is any of git's business.
      env: {
        PATH: process.env.PATH,
        HOME: os.tmpdir(),
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ASKPASS: '',
        ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
        ...(process.env.https_proxy ? { https_proxy: process.env.https_proxy } : {}),
        ...(process.env.NO_PROXY ? { NO_PROXY: process.env.NO_PROXY } : {}),
        ...(process.env.GIT_SSL_CAINFO ? { GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new IngestError('clone_timeout', `Clone did not finish within ${timeoutMs}ms.`, 504));
    }, timeoutMs);

    child.stderr?.on('data', (d) => {
      // Bounded: a hostile remote can stream unbounded output at us.
      if (stderr.length < 4000) stderr += String(d);
    });
    child.on('error', (err) =>
      finish(reject, new IngestError('clone_failed', `Could not run git: ${err.message}`, 500)),
    );
    child.on('close', (code) => {
      if (code === 0) return finish(resolve, { ok: true });
      const detail = stderr.trim().slice(0, 300);
      // GitHub answers a missing OR private repo with an auth challenge, and
      // with prompts disabled git reports "could not read Username" — which
      // reads like a bug in this app rather than "that repo isn't public".
      if (/could not read Username|Authentication failed|terminal prompts disabled/i.test(detail)) {
        return finish(
          reject,
          new IngestError(
            'repo_not_public',
            'That repository could not be read anonymously — it is private or does not exist. Only public repositories can be indexed.',
            404,
          ),
        );
      }
      finish(reject, new IngestError('clone_failed', `git clone failed (exit ${code}): ${detail}`, 502));
    });
  });
}

async function makeTempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'yanallm-ws-'));
}

/**
 * Ingests from a git URL: validate, clone into a fresh temp dir, index, and
 * delete the checkout. The tree is NOT kept on disk — everything the feature
 * needs afterwards is in the in-memory index, and Fly's disk is ephemeral
 * anyway, so keeping it would be a leak with no upside.
 */
export async function ingestFromGitUrl(rawUrl, options = {}) {
  const validated = validateGitUrl(rawUrl);
  if (!validated.ok) throw new IngestError(validated.reason, validated.message, 400);

  const dir = await makeTempDir();
  try {
    await runGitClone(validated.url, dir, options);
    const built = await indexDirectory(dir, options);
    return {
      ...built,
      source: { type: 'git', url: validated.url, host: validated.host },
      name: validated.repoName,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Ingests from an uploaded zip / tar / tar.gz buffer. */
export async function ingestFromArchive(buffer, { name = 'upload', ...options } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new IngestError('empty_upload', 'Upload body was empty.', 400);
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new IngestError('upload_too_large', `Upload exceeds ${MAX_UPLOAD_BYTES} bytes.`, 413);
  }

  const dir = await makeTempDir();
  try {
    const extracted = await extractArchive({ buffer, destDir: dir, limits: options.limits });
    const built = await indexDirectory(dir, options);
    return {
      ...built,
      source: { type: 'archive', format: extracted.kind, skippedEntries: extracted.skipped.slice(0, 20) },
      name,
    };
  } catch (err) {
    if (err instanceof IngestError) throw err;
    throw new IngestError(err?.code ?? 'extract_failed', String(err?.message ?? err), 400);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * A clone lands the repo one directory down when the archive/repo has a single
 * top-level folder (GitHub tarballs always do). Descending through a lone
 * wrapper directory keeps every indexed path relative to what the user thinks
 * of as the repo root, which is what makes the citations readable.
 */
export async function indexDirectory(dir, options = {}) {
  const { readdir } = await import('node:fs/promises');
  let root = dir;
  for (let depth = 0; depth < 3; depth += 1) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    const visible = entries.filter((e) => e.name !== '.git');
    if (visible.length === 1 && visible[0].isDirectory()) {
      root = path.join(root, visible[0].name);
    } else {
      break;
    }
  }

  const { files, skipped, stats } = await walkTree(root, options);
  const index = buildIndex(files, options);
  return {
    index,
    bytes: estimateIndexBytes(index),
    stats: { ...stats, skipped },
  };
}

export { IngestError };

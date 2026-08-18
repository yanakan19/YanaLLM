// Bounded, in-memory, TTL'd store for text extracted from uploaded files.
//
// Deliberately never touches disk. The deploy target (see deploy/fly/) runs
// this process in an ephemeral container that can be moved or restarted at
// any moment, so a file written to disk is both untrustworthy state and a
// leak of user content that outlives the request that produced it. Keeping
// extracted text in memory means the worst case of a crash is "the user
// re-attaches the file", and nothing user-supplied is ever persisted.
//
// Consequences of that choice, same as server/rateLimit.js: contents vanish
// on restart and are per-process, not per-cluster. If you ever run more than
// one instance, an upload id is only usable by the instance that minted it —
// put sticky sessions in front, or move this behind a real object store.

import { randomUUID } from 'node:crypto';

/** How long an extracted upload stays usable before it is swept. */
export const UPLOAD_TTL_MS = Number(process.env.UPLOAD_TTL_MS) || 30 * 60 * 1000;

/** Hard ceiling on live uploads, so the map can't grow without bound. */
export const MAX_STORED_UPLOADS = Number(process.env.MAX_STORED_UPLOADS) || 200;

/**
 * Hard ceiling on total extracted characters held at once (~2 bytes/char in
 * V8, so the default is roughly 40MB of strings). Bounding entries alone
 * would not be enough: 200 novels is a very different amount of memory from
 * 200 shopping lists.
 */
export const MAX_STORE_CHARS = Number(process.env.MAX_STORE_CHARS) || 20_000_000;

/**
 * @param {object} [opts]
 * @param {number} [opts.ttlMs]
 * @param {number} [opts.maxEntries]
 * @param {number} [opts.maxTotalChars]
 * @param {() => number} [opts.now] injectable clock (tests)
 */
export function createUploadStore({
  ttlMs = UPLOAD_TTL_MS,
  maxEntries = MAX_STORED_UPLOADS,
  maxTotalChars = MAX_STORE_CHARS,
  now = Date.now,
} = {}) {
  if (!(ttlMs > 0)) throw new Error('ttlMs must be > 0');
  if (!(maxEntries > 0)) throw new Error('maxEntries must be > 0');
  if (!(maxTotalChars > 0)) throw new Error('maxTotalChars must be > 0');

  /** @type {Map<string, { id, name, kind, fence, bytes, text, createdAt, expiresAt }>} */
  const entries = new Map();
  let totalChars = 0;

  function drop(id) {
    const entry = entries.get(id);
    if (!entry) return false;
    totalChars -= entry.text.length;
    entries.delete(id);
    return true;
  }

  /** Removes every entry whose TTL has elapsed. Returns how many went. */
  function sweep(t = now()) {
    let removed = 0;
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= t) {
        drop(id);
        removed += 1;
      }
    }
    return removed;
  }

  // Map preserves insertion order, so the first key is always the oldest
  // entry. When the store is full we drop from that end rather than
  // rejecting the new upload: a user who has just picked a file should not
  // be told "no" because of someone else's hour-old attachment. The cost is
  // that a very old id can go stale early, which /api/chat already reports
  // as `unknown_upload` — the same thing TTL expiry looks like.
  function evictOldest() {
    const oldest = entries.keys().next();
    if (oldest.done) return false;
    return drop(oldest.value);
  }

  /**
   * Stores extracted text and returns its metadata record.
   * @param {{ name: string, kind: string, fence?: string, bytes: number, text: string }} file
   */
  function put({ name, kind, fence = 'text', bytes, text }) {
    const t = now();
    sweep(t);

    const id = `up_${randomUUID()}`;
    const entry = {
      id,
      name,
      kind,
      // Markdown language hint for the fenced block this file becomes in
      // the prompt — decided at extraction time, needed at assembly time.
      fence,
      bytes,
      text,
      chars: text.length,
      createdAt: t,
      expiresAt: t + ttlMs,
    };

    entries.set(id, entry);
    totalChars += text.length;

    while ((entries.size > maxEntries || totalChars > maxTotalChars) && entries.size > 1) {
      evictOldest();
    }

    return describe(entry);
  }

  /** Full record including `text`, or null when unknown/expired. */
  function get(id, t = now()) {
    const entry = entries.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= t) {
      drop(id);
      return null;
    }
    return entry;
  }

  /** Metadata only — safe to hand back to a client. */
  function describe(entry) {
    return {
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      bytes: entry.bytes,
      chars: entry.chars,
      expiresAt: new Date(entry.expiresAt).toISOString(),
    };
  }

  return {
    put,
    get,
    describe,
    remove: (id) => drop(id),
    sweep,
    ttlMs,
    maxEntries,
    maxTotalChars,
    clear: () => {
      entries.clear();
      totalChars = 0;
    },
    get size() {
      return entries.size;
    },
    get chars() {
      return totalChars;
    },
  };
}

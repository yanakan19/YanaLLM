import { randomUUID } from 'node:crypto';

// A bounded in-memory store for workspaces and skills.
//
// THREE limits, because any one of them alone leaves a hole:
//   - TTL:         an abandoned workspace must not pin memory forever.
//   - TOTAL BYTES: a hundred small live workspaces are just as fatal as one
//                  huge stale one, so TTL alone is not enough.
//   - ENTRY COUNT: a cheap upper bound on bookkeeping regardless of size.
//
// Eviction is oldest-first by LAST ACCESS (a get() touches the entry). Strict
// insertion order would evict the workspace someone is actively chatting with
// in favour of one nobody has touched since it was created; LRU is what makes
// "the thing I'm using stays" true. Entries carry an optional `dispose` so the
// temp directory backing a clone is deleted with it — otherwise eviction frees
// heap and leaks disk, which on a small Fly volume is the worse of the two.

export const REGISTRY_DEFAULTS = Object.freeze({
  ttlMs: Number(process.env.WORKSPACE_TTL_MS) || 60 * 60 * 1000,
  maxTotalBytes: Number(process.env.WORKSPACE_REGISTRY_MAX_BYTES) || 128 * 1024 * 1024,
  maxEntries: Number(process.env.WORKSPACE_REGISTRY_MAX_ENTRIES) || 24,
});

export class BoundedRegistry {
  constructor(options = {}) {
    const opts = { ...REGISTRY_DEFAULTS, ...options };
    this.ttlMs = opts.ttlMs;
    this.maxTotalBytes = opts.maxTotalBytes;
    this.maxEntries = opts.maxEntries;
    // Injectable clock so TTL behaviour is testable without sleeping.
    this.now = opts.now ?? (() => Date.now());
    this.entries = new Map(); // id -> { id, kind, bytes, createdAt, lastAccessAt, value, dispose }
    this.totalBytes = 0;
  }

  /** Drops every entry past its TTL. Called on every read and write path. */
  sweep() {
    const now = this.now();
    const dead = [];
    for (const entry of this.entries.values()) {
      if (now - entry.lastAccessAt >= this.ttlMs) dead.push(entry.id);
    }
    for (const id of dead) this.#remove(id, 'expired');
    return dead;
  }

  #remove(id, reason) {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    this.totalBytes -= entry.bytes;
    if (this.totalBytes < 0) this.totalBytes = 0;
    // A dispose that throws must never take down the request that triggered
    // the eviction — the entry is already gone from the registry either way.
    Promise.resolve()
      .then(() => entry.dispose?.(reason))
      .catch(() => {});
    return true;
  }

  /** Evicts least-recently-used entries until both budgets are satisfied. */
  #enforceBudgets() {
    const byAge = () => [...this.entries.values()].sort((a, b) => a.lastAccessAt - b.lastAccessAt);
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldest = byAge()[0];
      if (!oldest) break;
      this.#remove(oldest.id, 'evicted');
    }
  }

  /**
   * Stores a value. `bytes` is the caller's own footprint estimate — the
   * registry cannot measure an arbitrary object graph, so accuracy of the
   * budget depends on the caller being honest and pessimistic.
   */
  set(kind, value, { bytes = 0, dispose, id = randomUUID() } = {}) {
    this.sweep();
    if (this.entries.has(id)) this.#remove(id, 'replaced');

    // A single item larger than the whole budget would otherwise evict every
    // other entry and then still sit there over budget.
    if (bytes > this.maxTotalBytes) {
      const err = new Error(`Item is ${bytes} bytes, over the ${this.maxTotalBytes}-byte registry budget.`);
      err.code = 'over_budget';
      throw err;
    }

    const now = this.now();
    this.entries.set(id, { id, kind, bytes, createdAt: now, lastAccessAt: now, value, dispose });
    this.totalBytes += bytes;
    this.#enforceBudgets();
    return id;
  }

  /** Returns the value and refreshes both its TTL and its LRU position. */
  get(id) {
    this.sweep();
    const entry = this.entries.get(id);
    if (!entry) return null;
    entry.lastAccessAt = this.now();
    return entry.value;
  }

  has(id) {
    this.sweep();
    return this.entries.has(id);
  }

  delete(id) {
    return this.#remove(id, 'deleted');
  }

  /** Metadata only — never the indexed file contents. */
  list(kind) {
    this.sweep();
    return [...this.entries.values()]
      .filter((e) => (kind ? e.kind === kind : true))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((e) => ({
        id: e.id,
        kind: e.kind,
        bytes: e.bytes,
        createdAt: new Date(e.createdAt).toISOString(),
        expiresAt: new Date(e.lastAccessAt + this.ttlMs).toISOString(),
        summary: e.value?.summary ?? null,
      }));
  }

  stats() {
    this.sweep();
    return {
      entries: this.entries.size,
      totalBytes: this.totalBytes,
      maxTotalBytes: this.maxTotalBytes,
      maxEntries: this.maxEntries,
      ttlMs: this.ttlMs,
    };
  }

  /** Test seam / shutdown: drop everything and run every dispose. */
  clear() {
    for (const id of [...this.entries.keys()]) this.#remove(id, 'cleared');
  }
}

// The process-wide registry. Workspaces and skills share one byte budget on
// purpose: they compete for the same finite memory, and separate budgets would
// just be two numbers to get wrong.
export const registry = new BoundedRegistry();

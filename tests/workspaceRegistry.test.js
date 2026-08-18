import { describe, it, expect, vi } from 'vitest';
import { BoundedRegistry } from '../server/workspace/registry.js';

/** A registry with a controllable clock, so TTL is tested without sleeping. */
function makeRegistry(options = {}) {
  let now = 1_000_000;
  const reg = new BoundedRegistry({ ttlMs: 1000, maxTotalBytes: 1000, maxEntries: 3, now: () => now, ...options });
  return { reg, advance: (ms) => { now += ms; }, at: () => now };
}

describe('BoundedRegistry — basic storage', () => {
  it('stores and retrieves a value by generated id', () => {
    const { reg } = makeRegistry();
    const id = reg.set('workspace', { name: 'a' }, { bytes: 10 });
    expect(typeof id).toBe('string');
    expect(reg.get(id)).toEqual({ name: 'a' });
    expect(reg.has(id)).toBe(true);
  });

  it('returns null for an unknown id rather than throwing', () => {
    const { reg } = makeRegistry();
    expect(reg.get('nope')).toBeNull();
    expect(reg.has('nope')).toBe(false);
  });

  it('tracks total bytes across entries', () => {
    const { reg } = makeRegistry();
    reg.set('workspace', {}, { bytes: 100 });
    reg.set('workspace', {}, { bytes: 250 });
    expect(reg.stats().totalBytes).toBe(350);
  });

  it('deletes an entry and reclaims its bytes', () => {
    const { reg } = makeRegistry();
    const id = reg.set('workspace', {}, { bytes: 100 });
    expect(reg.delete(id)).toBe(true);
    expect(reg.stats().totalBytes).toBe(0);
    expect(reg.get(id)).toBeNull();
    expect(reg.delete(id)).toBe(false);
  });

  it('filters list() by kind and never exposes the stored value', () => {
    const { reg } = makeRegistry();
    reg.set('workspace', { summary: 'ws' }, { bytes: 1 });
    reg.set('skill', { summary: 'sk' }, { bytes: 1 });
    expect(reg.list('workspace').map((e) => e.summary)).toEqual(['ws']);
    expect(reg.list('skill').map((e) => e.summary)).toEqual(['sk']);
    expect(reg.list()).toHaveLength(2);
    for (const entry of reg.list()) expect(entry).not.toHaveProperty('value');
  });
});

describe('BoundedRegistry — TTL', () => {
  it('expires an entry once its TTL has elapsed', () => {
    const { reg, advance } = makeRegistry();
    const id = reg.set('workspace', { name: 'a' }, { bytes: 10 });
    advance(999);
    // has() is used rather than get() here: get() deliberately refreshes the
    // TTL, so reading with it would be testing the refresh, not the expiry.
    expect(reg.has(id)).toBe(true);
    advance(1);
    expect(reg.has(id)).toBe(false);
    expect(reg.get(id)).toBeNull();
  });

  it('reclaims bytes when an entry expires', () => {
    const { reg, advance } = makeRegistry();
    reg.set('workspace', {}, { bytes: 500 });
    advance(2000);
    expect(reg.stats().totalBytes).toBe(0);
  });

  it('refreshes the TTL on access, so an in-use workspace survives', () => {
    const { reg, advance } = makeRegistry();
    const id = reg.set('workspace', { name: 'a' }, { bytes: 10 });
    for (let i = 0; i < 5; i += 1) {
      advance(900);
      expect(reg.get(id)).not.toBeNull(); // each get pushes the deadline out
    }
    advance(1001);
    expect(reg.get(id)).toBeNull();
  });

  it('runs the dispose hook when an entry expires', async () => {
    const { reg, advance } = makeRegistry();
    const dispose = vi.fn();
    reg.set('workspace', {}, { bytes: 10, dispose });
    advance(2000);
    reg.sweep();
    await Promise.resolve();
    expect(dispose).toHaveBeenCalledWith('expired');
  });

  it('reports an expiry time that moves forward with access', () => {
    const { reg, advance } = makeRegistry();
    const id = reg.set('workspace', {}, { bytes: 10 });
    const first = reg.list()[0].expiresAt;
    advance(500);
    reg.get(id);
    expect(reg.list()[0].expiresAt > first).toBe(true);
  });
});

describe('BoundedRegistry — eviction', () => {
  it('evicts the least recently used entry when over the byte budget', () => {
    const { reg, advance } = makeRegistry();
    const a = reg.set('workspace', { n: 'a' }, { bytes: 400 });
    advance(1);
    const b = reg.set('workspace', { n: 'b' }, { bytes: 400 });
    advance(1);
    const c = reg.set('workspace', { n: 'c' }, { bytes: 400 }); // 1200 > 1000

    expect(reg.get(a)).toBeNull(); // oldest went first
    expect(reg.get(b)).not.toBeNull();
    expect(reg.get(c)).not.toBeNull();
    expect(reg.stats().totalBytes).toBeLessThanOrEqual(1000);
  });

  it('keeps the entry that is actually being used, not merely the newest', () => {
    // The reason eviction is LRU and not insertion-order: a workspace someone
    // is mid-conversation with must not lose to one nobody has touched.
    const { reg, advance } = makeRegistry();
    const a = reg.set('workspace', { n: 'a' }, { bytes: 400 });
    advance(1);
    const b = reg.set('workspace', { n: 'b' }, { bytes: 400 });
    advance(1);
    reg.get(a); // a is in active use
    advance(1);
    reg.set('workspace', { n: 'c' }, { bytes: 400 });

    expect(reg.get(a)).not.toBeNull();
    expect(reg.get(b)).toBeNull();
  });

  it('evicts when over the entry-count cap even if bytes are tiny', () => {
    const { reg, advance } = makeRegistry();
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(reg.set('workspace', { i }, { bytes: 1 }));
      advance(1);
    }
    expect(reg.stats().entries).toBe(3);
    expect(reg.get(ids[0])).toBeNull();
    expect(reg.get(ids[1])).toBeNull();
    expect(reg.get(ids[4])).not.toBeNull();
  });

  it('runs dispose on an evicted entry so its temp dir is cleaned up', async () => {
    const { reg, advance } = makeRegistry();
    const dispose = vi.fn();
    reg.set('workspace', {}, { bytes: 600, dispose });
    advance(1);
    reg.set('workspace', {}, { bytes: 600 });
    await Promise.resolve();
    expect(dispose).toHaveBeenCalledWith('evicted');
  });

  it('refuses an item larger than the whole budget instead of evicting everything for it', () => {
    const { reg } = makeRegistry();
    const keeper = reg.set('workspace', { n: 'keep' }, { bytes: 100 });
    expect(() => reg.set('workspace', {}, { bytes: 5000 })).toThrow(/over the .* registry budget/);
    expect(reg.get(keeper)).not.toBeNull(); // the existing entry survived
  });

  it('survives a dispose hook that throws', async () => {
    const { reg, advance } = makeRegistry();
    reg.set('workspace', {}, {
      bytes: 600,
      dispose: () => {
        throw new Error('cleanup exploded');
      },
    });
    advance(1);
    expect(() => reg.set('workspace', {}, { bytes: 600 })).not.toThrow();
    await Promise.resolve();
    expect(reg.stats().entries).toBe(1);
  });

  it('clear() empties the registry and disposes everything', async () => {
    const { reg } = makeRegistry();
    const dispose = vi.fn();
    reg.set('workspace', {}, { bytes: 10, dispose });
    reg.clear();
    await Promise.resolve();
    expect(reg.stats().entries).toBe(0);
    expect(reg.stats().totalBytes).toBe(0);
    expect(dispose).toHaveBeenCalledWith('cleared');
  });

  it('replacing an explicit id does not double-count its bytes', () => {
    const { reg } = makeRegistry();
    reg.set('workspace', { v: 1 }, { bytes: 100, id: 'fixed' });
    reg.set('workspace', { v: 2 }, { bytes: 100, id: 'fixed' });
    expect(reg.stats().totalBytes).toBe(100);
    expect(reg.get('fixed')).toEqual({ v: 2 });
  });
});

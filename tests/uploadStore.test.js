import { describe, it, expect } from 'vitest';
import { createUploadStore } from '../server/uploadStore.js';

/** A store with a controllable clock, so TTL is tested without waiting. */
function storeWithClock(opts = {}) {
  let t = 1_000_000;
  const store = createUploadStore({ now: () => t, ...opts });
  return { store, advance: (ms) => (t += ms), at: () => t };
}

const file = (over = {}) => ({ name: 'notes.txt', kind: 'text', bytes: 12, text: 'hello world', ...over });

describe('createUploadStore', () => {
  it('stores text under an id and hands back metadata without the content', () => {
    const { store } = storeWithClock();
    const meta = store.put(file());

    expect(meta.id).toMatch(/^up_/);
    expect(meta).toMatchObject({ name: 'notes.txt', kind: 'text', bytes: 12, chars: 11 });
    expect(meta).not.toHaveProperty('text');
    expect(typeof meta.expiresAt).toBe('string');

    expect(store.get(meta.id).text).toBe('hello world');
  });

  it('mints a distinct id per upload, even for identical files', () => {
    const { store } = storeWithClock();
    expect(store.put(file()).id).not.toBe(store.put(file()).id);
    expect(store.size).toBe(2);
  });

  it('returns null for an id it never issued', () => {
    const { store } = storeWithClock();
    expect(store.get('up_nope')).toBeNull();
  });
});

describe('upload TTL', () => {
  it('serves an entry right up to its expiry and not after', () => {
    const { store, advance } = storeWithClock({ ttlMs: 1000 });
    const { id } = store.put(file());

    advance(999);
    expect(store.get(id)).not.toBeNull();

    advance(1); // exactly at expiresAt
    expect(store.get(id)).toBeNull();
  });

  it('reclaims the characters of an expired entry when it is read', () => {
    const { store, advance } = storeWithClock({ ttlMs: 1000 });
    const { id } = store.put(file());
    expect(store.chars).toBe(11);

    advance(5000);
    store.get(id);
    expect(store.chars).toBe(0);
    expect(store.size).toBe(0);
  });

  it('sweeps every expired entry, leaving live ones alone', () => {
    const { store, advance } = storeWithClock({ ttlMs: 1000 });
    store.put(file({ text: 'old one' }));
    store.put(file({ text: 'old two' }));

    advance(600);
    const fresh = store.put(file({ text: 'fresh' }));

    advance(500); // the first two are past 1000ms, `fresh` is at 500ms
    expect(store.sweep()).toBe(2);
    expect(store.size).toBe(1);
    expect(store.get(fresh.id).text).toBe('fresh');
  });

  it('sweeps on write, so an idle-then-busy process does not hoard', () => {
    const { store, advance } = storeWithClock({ ttlMs: 1000 });
    store.put(file());
    store.put(file());
    advance(2000);

    store.put(file({ text: 'new' }));
    expect(store.size).toBe(1);
  });
});

describe('upload store bounds', () => {
  it('evicts the oldest entries once maxEntries is exceeded', () => {
    const { store } = storeWithClock({ maxEntries: 3 });
    const ids = [1, 2, 3, 4].map((n) => store.put(file({ text: `file ${n}` })).id);

    expect(store.size).toBe(3);
    expect(store.get(ids[0])).toBeNull();
    expect(store.get(ids[3]).text).toBe('file 4');
  });

  it('evicts on total characters too, not just entry count', () => {
    const { store } = storeWithClock({ maxEntries: 100, maxTotalChars: 20 });
    const first = store.put(file({ text: 'a'.repeat(15) }));
    const second = store.put(file({ text: 'b'.repeat(15) }));

    expect(store.get(first.id)).toBeNull();
    expect(store.get(second.id)).not.toBeNull();
    expect(store.chars).toBe(15);
  });

  it('keeps the newest entry even when it alone exceeds the char budget', () => {
    const { store } = storeWithClock({ maxTotalChars: 10 });
    const big = store.put(file({ text: 'x'.repeat(50) }));
    expect(store.get(big.id)).not.toBeNull();
    expect(store.size).toBe(1);
  });

  it('rejects nonsensical construction rather than misbehaving later', () => {
    expect(() => createUploadStore({ ttlMs: 0 })).toThrow(/ttlMs/);
    expect(() => createUploadStore({ maxEntries: 0 })).toThrow(/maxEntries/);
    expect(() => createUploadStore({ maxTotalChars: -1 })).toThrow(/maxTotalChars/);
  });
});

describe('removal', () => {
  it('forgets an entry on remove and reports whether it existed', () => {
    const { store } = storeWithClock();
    const { id } = store.put(file());

    expect(store.remove(id)).toBe(true);
    expect(store.get(id)).toBeNull();
    expect(store.chars).toBe(0);
    expect(store.remove(id)).toBe(false);
  });
});

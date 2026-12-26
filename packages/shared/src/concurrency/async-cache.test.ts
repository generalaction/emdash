import { describe, expect, it, vi } from 'vitest';
import { createManualClock, deferred } from '../testing';
import { createAsyncCache } from './async-cache';

describe('createAsyncCache', () => {
  it('caches loaded values and reloads after expiry on get', async () => {
    const clock = createManualClock();
    const load = vi.fn(async (key: string) => `${key}:${clock.now()}`);
    const cache = createAsyncCache<string, string>({
      key: (key) => key,
      ttlMs: 100,
      clock,
      load,
    });

    await expect(cache.get('a')).resolves.toBe('a:0');
    await expect(cache.get('a')).resolves.toBe('a:0');
    expect(load).toHaveBeenCalledTimes(1);

    await clock.advanceBy(150);
    await expect(cache.get('a')).resolves.toBe('a:150');
    expect(load).toHaveBeenCalledTimes(2);

    await cache.dispose();
  });

  it('does not let an older load overwrite a newer set', async () => {
    const gate = deferred<string>();
    const cache = createAsyncCache<string, string>({
      key: (key) => key,
      load: () => gate.promise,
    });

    const pending = cache.get('a');
    cache.set('a', 'new');
    gate.resolve('old');

    await expect(pending).resolves.toBe('old');
    expect(cache.peek('a')).toBe('new');

    await cache.dispose();
  });

  describe('peek purity', () => {
    it('returns undefined past expiry without loading', async () => {
      const clock = createManualClock();
      const load = vi.fn(async (key: string) => key.toUpperCase());
      const cache = createAsyncCache<string, string>({
        key: (key) => key,
        ttlMs: 100,
        clock,
        load,
      });

      await cache.get('a');
      expect(cache.peek('a')).toBe('A');

      await clock.advanceBy(150);
      expect(cache.peek('a')).toBeUndefined();
      expect(load).toHaveBeenCalledTimes(1);

      await cache.dispose();
    });

    it('does not bump the eviction order — peeked entries are still evicted first', async () => {
      const cache = createAsyncCache<string, string>({
        key: (key) => key,
        maxEntries: 2,
        load: async (key) => key.toUpperCase(),
      });

      cache.set('a', 'A');
      cache.set('b', 'B');

      // A genuinely side-effect-free read must not refresh 'a' in the LRU order.
      expect(cache.peek('a')).toBe('A');

      cache.set('c', 'C');

      expect(cache.peek('a')).toBeUndefined();
      expect(cache.peek('b')).toBe('B');
      expect(cache.peek('c')).toBe('C');

      await cache.dispose();
    });

    it('evicts the least recently used entry after a get or set refreshes another', async () => {
      const cache = createAsyncCache<string, string>({
        key: (key) => key,
        maxEntries: 2,
        load: async (key) => key.toUpperCase(),
      });

      cache.set('a', 'A');
      cache.set('b', 'B');
      await expect(cache.get('a')).resolves.toBe('A');
      cache.set('c', 'C');
      expect(cache.peek('a')).toBe('A');
      expect(cache.peek('b')).toBeUndefined();

      cache.set('a', 'A2');
      cache.set('d', 'D');
      expect(cache.peek('a')).toBe('A2');
      expect(cache.peek('c')).toBeUndefined();

      await cache.dispose();
    });

    it('repeated expired peeks stay stable and get() still reloads afterwards', async () => {
      const clock = createManualClock();
      const load = vi.fn(async (key: string) => `${key}:${clock.now()}`);
      const cache = createAsyncCache<string, string>({
        key: (key) => key,
        ttlMs: 100,
        clock,
        load,
      });

      await cache.get('a');
      await clock.advanceBy(150);
      expect(cache.peek('a')).toBeUndefined();
      expect(cache.peek('a')).toBeUndefined();

      await expect(cache.get('a')).resolves.toBe('a:150');
      expect(load).toHaveBeenCalledTimes(2);

      await cache.dispose();
    });
  });

  describe('eviction with in-flight loads', () => {
    it('evicts older settled entries past an in-flight entry at the front', async () => {
      const gate = deferred<string>();
      const load = vi.fn(async (key: string) => {
        if (key === 'a') return gate.promise;
        return key.toUpperCase();
      });
      const cache = createAsyncCache<string, string>({
        key: (key) => key,
        maxEntries: 2,
        load,
      });

      const pendingA = cache.get('a');
      cache.set('b', 'B');
      cache.set('c', 'C');

      // 'a' is still in-flight and protected, so 'b' must be evicted instead of
      // leaving 3 entries cached.
      expect(cache.peek('b')).toBeUndefined();
      expect(cache.peek('c')).toBe('C');
      expect(cache.get('a')).toBe(pendingA);

      cache.set('d', 'D');
      expect(cache.peek('c')).toBeUndefined();
      expect(cache.peek('d')).toBe('D');

      gate.resolve('A');
      await expect(pendingA).resolves.toBe('A');
      expect(cache.peek('a')).toBe('A');
      expect(cache.peek('d')).toBe('D');

      await cache.dispose();
    });

    it('keeps a freshly written entry when only in-flight entries occupy the remaining slots', async () => {
      const gate = deferred<string>();
      const cache = createAsyncCache<string, string>({
        key: (key) => key,
        maxEntries: 1,
        load: async () => gate.promise,
      });

      const pendingA = cache.get('a');
      cache.set('b', 'B');
      expect(cache.peek('b')).toBe('B');

      cache.set('c', 'C');
      expect(cache.peek('b')).toBeUndefined();
      expect(cache.peek('c')).toBe('C');

      gate.resolve('A');
      await expect(pendingA).resolves.toBe('A');
      expect(cache.peek('a')).toBe('A');
      expect(cache.peek('c')).toBeUndefined();

      await cache.dispose();
    });
  });
});

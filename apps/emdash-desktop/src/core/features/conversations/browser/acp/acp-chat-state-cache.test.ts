import type { ChatState } from '@emdash/chat-ui';
import { deferred } from '@emdash/shared/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearPrefetchedAcpHistory,
  consumePrefetchedAcpHistory,
  consumeResolvedPrefetchedAcpHistory,
  invalidatePrefetchedAcpHistory,
  PREFETCH_TTL_MS,
  prefetchAcpCachedHistory,
  type PrefetchedCachedHistory,
} from '@core/features/conversations/api/browser/acp-transcript-prefetch';
import { AcpChatStateCache } from './acp-chat-state-cache';

const getCachedHistory = vi.hoisted(() => vi.fn());
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({
    acp: { getCachedHistory },
  }),
}));

function fakeChatState(turnCount = 1) {
  const observe = vi.fn();
  const setPendingPrompt = vi.fn();
  const setPermissions = vi.fn();
  const dispose = vi.fn();
  const state = {
    transcript: {
      observe,
      state: {
        displayTurns: Array.from({ length: turnCount }, (_, i) => ({ id: `t${i}`, seq: i })),
      },
    },
    session: {
      setPendingPrompt,
      setPermissions,
    },
    dispose,
  } as unknown as ChatState;
  return { state, observe, setPendingPrompt, setPermissions, dispose };
}

afterEach(() => {
  vi.useRealTimers();
  clearPrefetchedAcpHistory();
  getCachedHistory.mockReset();
});

describe('AcpChatStateCache', () => {
  it('parks warm states, detaches ephemeral live state, and returns the exact instance on take', () => {
    const cache = new AcpChatStateCache({ maxEntries: 4, ttlMs: 60_000 });
    const warm = fakeChatState(2);

    cache.park('conv-1', warm.state, 'sess-1');
    expect(cache.size).toBe(1);
    expect(cache.has('conv-1')).toBe(true);
    expect(warm.observe).toHaveBeenCalledWith(null);
    expect(warm.setPendingPrompt).toHaveBeenCalledWith(null);
    expect(warm.setPermissions).toHaveBeenCalledWith([]);
    expect(warm.dispose).not.toHaveBeenCalled();

    const taken = cache.take('conv-1', 'sess-1');
    expect(taken).toBe(warm.state);
    expect(cache.size).toBe(0);
    expect(cache.take('conv-1', 'sess-1')).toBeUndefined();
    cache.clear();
  });

  it('disposes empty transcripts immediately instead of occupying an LRU slot', () => {
    const cache = new AcpChatStateCache({ maxEntries: 4, ttlMs: 60_000 });
    const empty = fakeChatState(0);

    cache.park('conv-empty', empty.state, null);
    expect(cache.size).toBe(0);
    expect(empty.dispose).toHaveBeenCalledOnce();
  });

  it('evicts the least-recently-used entry when exceeding maxEntries and expires after ttlMs', () => {
    vi.useFakeTimers();
    const cache = new AcpChatStateCache({ maxEntries: 2, ttlMs: 5_000 });
    const a = fakeChatState(1);
    const b = fakeChatState(1);
    const c = fakeChatState(1);

    cache.park('a', a.state, 's-a');
    cache.park('b', b.state, 's-b');
    cache.park('c', c.state, 's-c');

    expect(a.dispose).toHaveBeenCalledOnce();
    expect(cache.has('a')).toBe(false);
    expect(cache.has('b')).toBe(true);
    expect(cache.has('c')).toBe(true);

    vi.advanceTimersByTime(5_000);
    expect(b.dispose).toHaveBeenCalledOnce();
    expect(c.dispose).toHaveBeenCalledOnce();
    expect(cache.size).toBe(0);
  });

  it('rejects and disposes a parked state when sessionId mismatches', () => {
    const cache = new AcpChatStateCache();
    const warm = fakeChatState(1);
    cache.park('conv-1', warm.state, 'sess-old');

    expect(cache.take('conv-1', 'sess-new')).toBeUndefined();
    expect(warm.dispose).toHaveBeenCalledOnce();
    expect(cache.size).toBe(0);

    const warm2 = fakeChatState(1);
    cache.park('conv-2', warm2.state, 'sess-old');
    expect(cache.take('conv-2', null)).toBeUndefined();
    expect(warm2.dispose).toHaveBeenCalledOnce();
  });

  it('tracks verified-empty conversations with session mismatch, park clearing, and TTL expiry', () => {
    vi.useFakeTimers();
    const cache = new AcpChatStateCache({ maxEntries: 4, ttlMs: 5_000 });

    cache.markKnownEmpty('conv-empty', 'sess-1');
    expect(cache.size).toBe(0);
    expect(cache.isKnownEmpty('conv-empty', 'sess-1')).toBe(true);
    expect(cache.isKnownEmpty('conv-empty', 'sess-other')).toBe(false);
    // Mismatch clears the stale knownEmpty marker.
    expect(cache.isKnownEmpty('conv-empty', 'sess-1')).toBe(false);

    cache.markKnownEmpty('conv-empty', 'sess-2');
    const populated = fakeChatState(1);
    cache.park('conv-empty', populated.state, 'sess-2');
    expect(cache.isKnownEmpty('conv-empty', 'sess-2')).toBe(false);

    cache.markKnownEmpty('conv-expire', 'sess-3');
    vi.advanceTimersByTime(5_000);
    expect(cache.isKnownEmpty('conv-expire', 'sess-3')).toBe(false);
    cache.clear();
  });
});

describe('acp-transcript-prefetch', () => {
  it('deduplicates in-flight reads and hands off pending or resolved snapshots one-shot', async () => {
    const gate = deferred<PrefetchedCachedHistory>();
    getCachedHistory.mockReturnValueOnce(gate.promise);

    prefetchAcpCachedHistory('conv-1', 1_000);
    prefetchAcpCachedHistory('conv-1', 1_050);
    await vi.waitFor(() => expect(getCachedHistory).toHaveBeenCalledTimes(1));

    const pending = consumePrefetchedAcpHistory('conv-1', 1_100);
    expect(pending?.kind).toBe('pending');
    expect(consumePrefetchedAcpHistory('conv-1', 1_100)).toBeNull();

    const snapshot: PrefetchedCachedHistory = {
      turns: [],
      nextCursor: null,
      sessionId: 's1',
      updatedAt: 1_000,
    };
    gate.resolve(snapshot);
    expect(pending?.kind === 'pending' ? await pending.promise : null).toEqual(snapshot);

    // Resolved prefetch hands off synchronously.
    getCachedHistory.mockResolvedValueOnce(snapshot);
    prefetchAcpCachedHistory('conv-2', 2_000);
    await vi.waitFor(() => expect(getCachedHistory).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    const resolved = consumePrefetchedAcpHistory('conv-2', 2_100);
    expect(resolved).toEqual({ kind: 'resolved', snapshot });
  });

  it('expires stale entries and clears invalidated or failed prefetches', async () => {
    const snapshot: PrefetchedCachedHistory = {
      turns: [],
      nextCursor: null,
      sessionId: 's1',
      updatedAt: 1_000,
    };
    getCachedHistory.mockResolvedValueOnce(snapshot);
    prefetchAcpCachedHistory('conv-expire', 1_000);
    await vi.waitFor(() => expect(getCachedHistory).toHaveBeenCalledTimes(1));
    expect(consumePrefetchedAcpHistory('conv-expire', 1_000 + PREFETCH_TTL_MS + 1)).toBeNull();

    getCachedHistory.mockResolvedValueOnce(snapshot);
    prefetchAcpCachedHistory('conv-inv', 2_000);
    invalidatePrefetchedAcpHistory('conv-inv');
    expect(consumePrefetchedAcpHistory('conv-inv', 2_000)).toBeNull();

    getCachedHistory.mockRejectedValueOnce(new Error('sqlite busy'));
    prefetchAcpCachedHistory('conv-fail', 3_000);
    await vi.waitFor(() => expect(getCachedHistory).toHaveBeenCalledTimes(3));
    await Promise.resolve();
    await Promise.resolve();
    expect(consumePrefetchedAcpHistory('conv-fail', 3_100)).toBeNull();

    // Null cache misses must not be cached for 30s so a subsequent snapshot write is seen.
    getCachedHistory.mockResolvedValueOnce(null);
    prefetchAcpCachedHistory('conv-miss', 4_000);
    await vi.waitFor(() => expect(getCachedHistory).toHaveBeenCalledTimes(4));
    await Promise.resolve();
    await Promise.resolve();
    expect(consumePrefetchedAcpHistory('conv-miss', 4_100)).toBeNull();
  });

  it('synchronously consumes resolved prefetches on frame 0 while leaving pending prefetches intact', async () => {
    const gate = deferred<PrefetchedCachedHistory>();
    getCachedHistory.mockReturnValueOnce(gate.promise);
    prefetchAcpCachedHistory('conv-pending', 1_000);

    // Pending prefetch is untouched by consumeResolvedPrefetchedAcpHistory.
    expect(consumeResolvedPrefetchedAcpHistory('conv-pending', 's1', 1_050)).toBeNull();
    expect(consumePrefetchedAcpHistory('conv-pending', 1_050)?.kind).toBe('pending');

    const snapshot: PrefetchedCachedHistory = {
      turns: [],
      nextCursor: null,
      sessionId: 's1',
      updatedAt: 1_000,
    };
    getCachedHistory.mockResolvedValueOnce(snapshot);
    prefetchAcpCachedHistory('conv-ready', 2_000);
    await vi.waitFor(() => expect(getCachedHistory).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();

    expect(consumeResolvedPrefetchedAcpHistory('conv-ready', 's1', 2_100)).toEqual(snapshot);
    expect(consumeResolvedPrefetchedAcpHistory('conv-ready', 's1', 2_100)).toBeNull();

    // Session mismatch discards the prefetched snapshot.
    getCachedHistory.mockResolvedValueOnce(snapshot);
    prefetchAcpCachedHistory('conv-mismatch', 3_000);
    await vi.waitFor(() => expect(getCachedHistory).toHaveBeenCalledTimes(3));
    await Promise.resolve();
    await Promise.resolve();
    expect(consumeResolvedPrefetchedAcpHistory('conv-mismatch', 's-other', 3_100)).toBeNull();
  });
});

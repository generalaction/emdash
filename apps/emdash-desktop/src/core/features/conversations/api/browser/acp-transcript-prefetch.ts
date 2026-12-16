import {
  getConversationsClient,
  type ConversationsClient,
} from '@core/features/conversations/api/browser/client';

export const PREFETCH_MAX_ENTRIES = 24;
export const PREFETCH_TTL_MS = 30_000;
export const HOVER_PREFETCH_DELAY_MS = 150;

export type PrefetchedCachedHistory = Awaited<
  ReturnType<ConversationsClient['acp']['getCachedHistory']>
>;

type PrefetchEntry =
  | {
      kind: 'pending';
      promise: Promise<PrefetchedCachedHistory>;
      expiresAt: number;
    }
  | {
      kind: 'resolved';
      snapshot: PrefetchedCachedHistory;
      expiresAt: number;
    };

export type ConsumedPrefetch =
  | { kind: 'resolved'; snapshot: PrefetchedCachedHistory }
  | { kind: 'pending'; promise: Promise<PrefetchedCachedHistory> };

const entries = new Map<string, PrefetchEntry>();

/**
 * Starts a read-only SQLite cached-history prefetch for `conversationId`.
 * Never spawns a provider CLI or wakes a suspended runtime session.
 */
export function prefetchAcpCachedHistory(conversationId: string, now = Date.now()): void {
  const existing = entries.get(conversationId);
  if (existing && existing.expiresAt > now) return;
  if (existing) entries.delete(conversationId);

  while (entries.size >= PREFETCH_MAX_ENTRIES) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) break;
    entries.delete(oldestKey);
  }

  const expiresAt = now + PREFETCH_TTL_MS;
  const promise: Promise<PrefetchedCachedHistory> = Promise.resolve()
    .then(() => getConversationsClient())
    .then((client) => {
      if (typeof client.acp?.getCachedHistory !== 'function') return null;
      return client.acp.getCachedHistory({ conversationId });
    })
    .then(
      (snapshot) => {
        const current = entries.get(conversationId);
        if (current?.kind === 'pending' && current.promise === promise) {
          if (snapshot === null) {
            // Never cache a miss for 30s: a snapshot written right after hover
            // must be visible on the subsequent click.
            entries.delete(conversationId);
          } else {
            entries.set(conversationId, {
              kind: 'resolved',
              snapshot,
              expiresAt,
            });
          }
        }
        return snapshot;
      },
      () => {
        const current = entries.get(conversationId);
        if (current?.kind === 'pending' && current.promise === promise) {
          entries.delete(conversationId);
        }
        return null;
      }
    );

  entries.set(conversationId, { kind: 'pending', promise, expiresAt });
}

function isSessionCompatible(
  cachedSessionId: string | null,
  expectedSessionId?: string | null
): boolean {
  if (expectedSessionId === null && cachedSessionId !== null) return false;
  if (
    typeof expectedSessionId === 'string' &&
    cachedSessionId !== null &&
    cachedSessionId !== expectedSessionId
  ) {
    return false;
  }
  return true;
}

/**
 * Synchronous one-shot consumption of an already-resolved prefetched snapshot
 * for frame-0 store construction. Leaves in-flight (`pending`) entries intact
 * so async bootstrap can still join them without duplicating the Wire RPC.
 */
export function consumeResolvedPrefetchedAcpHistory(
  conversationId: string,
  expectedSessionId?: string | null,
  now = Date.now()
): NonNullable<PrefetchedCachedHistory> | null {
  const entry = entries.get(conversationId);
  if (!entry || entry.kind !== 'resolved') return null;
  entries.delete(conversationId);
  if (entry.expiresAt <= now || !entry.snapshot) return null;
  if (!isSessionCompatible(entry.snapshot.sessionId, expectedSessionId)) return null;
  return entry.snapshot;
}

/**
 * One-shot consumption of a prefetched cached history snapshot. Returns a
 * synchronous `{ kind: 'resolved' }` hit when hover/pointerdown prefetch already
 * finished, or `{ kind: 'pending', promise }` to join an in-flight read without
 * issuing a duplicate Wire RPC.
 */
export function consumePrefetchedAcpHistory(
  conversationId: string,
  now = Date.now()
): ConsumedPrefetch | null {
  const entry = entries.get(conversationId);
  if (!entry) return null;
  entries.delete(conversationId);
  if (entry.expiresAt <= now) return null;
  return entry.kind === 'resolved'
    ? { kind: 'resolved', snapshot: entry.snapshot }
    : { kind: 'pending', promise: entry.promise };
}

export function invalidatePrefetchedAcpHistory(conversationId: string): void {
  entries.delete(conversationId);
}

export function clearPrefetchedAcpHistory(): void {
  entries.clear();
}

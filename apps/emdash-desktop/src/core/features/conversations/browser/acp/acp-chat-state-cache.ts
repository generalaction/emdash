import type { ChatState } from '@emdash/chat-ui';

export const CHAT_STATE_LRU_MAX = 16;
export const CHAT_STATE_LRU_TTL_MS = 5 * 60 * 1000; // 5 minutes

type ParkedChatState = {
  state: ChatState;
  sessionId: string | null;
  parkedAt: number;
  timer: ReturnType<typeof setTimeout>;
};

type KnownEmptyEntry = {
  sessionId: string | null;
  parkedAt: number;
  timer: ReturnType<typeof setTimeout>;
};

export type RetainedChatStateEntry = {
  state: ChatState;
  stale: boolean;
};

const KNOWN_EMPTY_MAX_ENTRIES = 64;

const SQLITE_UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

function isActivityNewerThan(
  lastInteractedAt: string | null | undefined,
  parkedAt: number
): boolean {
  if (!lastInteractedAt) return false;
  const normalized = SQLITE_UTC_TIMESTAMP_RE.test(lastInteractedAt)
    ? `${lastInteractedAt.replace(' ', 'T')}Z`
    : lastInteractedAt;
  const activityMs = Date.parse(normalized);
  return Number.isFinite(activityMs) && activityMs > parkedAt;
}

function sessionIdsCompatible(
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
 * Bounded LRU cache of detached `ChatState` instances (transcript + parseCaches +
 * heightmap + scroll + viewState), decoupled from the 5s Wire live-session grace
 * period in `AcpChatResourceManager`.
 *
 * When a chat tab is closed or replaced by another preview tab, `AcpChatStore`
 * tears down its Wire subscriptions after 5s but parks its warm `ChatState` here
 * for up to 5 minutes (capped at 16 conversations across tasks), making switches
 * back instant with preserved scroll position and syntax-highlight caches.
 *
 * Verified empty conversations are tracked separately in a lightweight bounded
 * set so switching back to an empty chat sets `historyKnown = true` synchronously
 * on frame 0 without occupying a heavy `ChatState` slot.
 */
export class AcpChatStateCache {
  private readonly _entries = new Map<string, ParkedChatState>();
  private readonly _knownEmpty = new Map<string, KnownEmptyEntry>();
  private readonly _maxEntries: number;
  private readonly _ttlMs: number;

  constructor(options?: { maxEntries?: number; ttlMs?: number }) {
    this._maxEntries = options?.maxEntries ?? CHAT_STATE_LRU_MAX;
    this._ttlMs = options?.ttlMs ?? CHAT_STATE_LRU_TTL_MS;
  }

  get size(): number {
    return this._entries.size;
  }

  has(conversationId: string): boolean {
    return this._entries.has(conversationId);
  }

  markKnownEmpty(conversationId: string, sessionId: string | null, parkedAt = Date.now()): void {
    this.evict(conversationId);
    const existing = this._knownEmpty.get(conversationId);
    if (existing) {
      clearTimeout(existing.timer);
      this._knownEmpty.delete(conversationId);
    }
    const timer = setTimeout(() => {
      this.clearKnownEmpty(conversationId);
    }, this._ttlMs);
    this._knownEmpty.set(conversationId, { sessionId, parkedAt, timer });

    while (this._knownEmpty.size > KNOWN_EMPTY_MAX_ENTRIES) {
      const oldestKey = this._knownEmpty.keys().next().value;
      if (oldestKey === undefined) break;
      this.clearKnownEmpty(oldestKey);
    }
  }

  isKnownEmpty(
    conversationId: string,
    expectedSessionId?: string | null,
    lastInteractedAt?: string | null
  ): boolean {
    const entry = this._knownEmpty.get(conversationId);
    if (!entry) return false;
    if (
      !sessionIdsCompatible(entry.sessionId, expectedSessionId) ||
      isActivityNewerThan(lastInteractedAt, entry.parkedAt)
    ) {
      this.clearKnownEmpty(conversationId);
      return false;
    }
    return true;
  }

  clearKnownEmpty(conversationId: string): void {
    const entry = this._knownEmpty.get(conversationId);
    if (!entry) return;
    this._knownEmpty.delete(conversationId);
    clearTimeout(entry.timer);
  }

  /**
   * Take ownership of a parked `ChatState`, removing it from the LRU pool and
   * cancelling its TTL timer. Returns `undefined` on miss or session mismatch
   * (disposing any mismatched state). When `lastInteractedAt` is newer than the
   * parked timestamp, `stale` is `true` so callers paint immediately while
   * refreshing authoritative history.
   */
  takeEntry(
    conversationId: string,
    expectedSessionId?: string | null,
    lastInteractedAt?: string | null
  ): RetainedChatStateEntry | undefined {
    const entry = this._entries.get(conversationId);
    if (!entry) return undefined;
    this._entries.delete(conversationId);
    clearTimeout(entry.timer);

    if (!sessionIdsCompatible(entry.sessionId, expectedSessionId)) {
      entry.state.dispose();
      return undefined;
    }
    return {
      state: entry.state,
      stale: isActivityNewerThan(lastInteractedAt, entry.parkedAt),
    };
  }

  take(conversationId: string, expectedSessionId?: string | null): ChatState | undefined {
    return this.takeEntry(conversationId, expectedSessionId)?.state;
  }

  /**
   * Park an unowned `ChatState` in the LRU pool. Empty transcripts are disposed
   * immediately instead of occupying an LRU slot.
   */
  park(
    conversationId: string,
    state: ChatState,
    sessionId: string | null,
    parkedAt = Date.now()
  ): void {
    if (this._maxEntries <= 0 || state.transcript.state.displayTurns.length === 0) {
      state.dispose();
      return;
    }
    this.clearKnownEmpty(conversationId);

    // Detach ephemeral live-session UI state and mark the transcript unavailable
    // so the next live `observe(snapshot)` reconciles any turns committed while parked.
    state.transcript.observe(null);
    state.session.setPendingPrompt(null);
    state.session.setPermissions([]);

    const existing = this._entries.get(conversationId);
    if (existing) {
      clearTimeout(existing.timer);
      this._entries.delete(conversationId);
      if (existing.state !== state) existing.state.dispose();
    }

    const timer = setTimeout(() => {
      this.evict(conversationId);
    }, this._ttlMs);
    this._entries.set(conversationId, { state, sessionId, parkedAt, timer });

    while (this._entries.size > this._maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.evict(oldestKey);
    }
  }

  evict(conversationId: string): void {
    this.clearKnownEmpty(conversationId);
    const entry = this._entries.get(conversationId);
    if (!entry) return;
    this._entries.delete(conversationId);
    clearTimeout(entry.timer);
    entry.state.dispose();
  }

  clear(): void {
    for (const entry of this._entries.values()) {
      clearTimeout(entry.timer);
      entry.state.dispose();
    }
    this._entries.clear();
    for (const entry of this._knownEmpty.values()) {
      clearTimeout(entry.timer);
    }
    this._knownEmpty.clear();
  }
}

export const acpChatStateCache = new AcpChatStateCache();

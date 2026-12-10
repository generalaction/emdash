import type { ChatState } from '@emdash/chat-ui';

export const CHAT_STATE_LRU_MAX = 16;
export const CHAT_STATE_LRU_TTL_MS = 5 * 60 * 1000; // 5 minutes

type ParkedChatState = {
  state: ChatState;
  sessionId: string | null;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * Bounded LRU cache of detached `ChatState` instances (transcript + parseCaches +
 * heightmap + scroll + viewState), decoupled from the 5s Wire live-session grace
 * period in `AcpChatResourceManager`.
 *
 * When a chat tab is closed or replaced by another preview tab, `AcpChatStore`
 * tears down its Wire subscriptions after 5s but parks its warm `ChatState` here
 * for up to 5 minutes (capped at 16 conversations across tasks), making switches
 * back instant with preserved scroll position and syntax-highlight caches.
 */
export class AcpChatStateCache {
  private readonly _entries = new Map<string, ParkedChatState>();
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

  /**
   * Take ownership of a parked `ChatState`, removing it from the LRU pool and
   * cancelling its TTL timer. Returns `undefined` on miss or session mismatch
   * (disposing any mismatched state).
   */
  take(conversationId: string, expectedSessionId?: string | null): ChatState | undefined {
    const entry = this._entries.get(conversationId);
    if (!entry) return undefined;
    this._entries.delete(conversationId);
    clearTimeout(entry.timer);

    if (expectedSessionId === null && entry.sessionId !== null) {
      entry.state.dispose();
      return undefined;
    }
    if (
      typeof expectedSessionId === 'string' &&
      entry.sessionId !== null &&
      entry.sessionId !== expectedSessionId
    ) {
      entry.state.dispose();
      return undefined;
    }
    return entry.state;
  }

  /**
   * Park an unowned `ChatState` in the LRU pool. Empty transcripts are disposed
   * immediately instead of occupying an LRU slot.
   */
  park(conversationId: string, state: ChatState, sessionId: string | null): void {
    if (this._maxEntries <= 0 || state.transcript.state.displayTurns.length === 0) {
      state.dispose();
      return;
    }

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
    this._entries.set(conversationId, { state, sessionId, timer });

    while (this._entries.size > this._maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.evict(oldestKey);
    }
  }

  evict(conversationId: string): void {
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
  }
}

export const acpChatStateCache = new AcpChatStateCache();

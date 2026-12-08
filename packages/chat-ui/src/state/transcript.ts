import type { HistoryPage, TranscriptSnapshot } from '@emdash/core/runtimes/acp/api/client';
import { batch, createSignal } from 'solid-js';
import { createStore, reconcile, unwrap } from 'solid-js/store';
import type { ChatItem, TranscriptTurn } from '@/model';

/**
 * Global turn lifecycle status.
 *
 * - `'generating'` — the agent is actively streaming content.
 * - `'cancelled'`  — the host called commit('cancelled'); stays until next turn.
 * - `'done'`       — the turn completed normally, or no turn has run yet.
 */
export type TurnStatus = 'generating' | 'cancelled' | 'done';

export type TranscriptState = {
  readonly committedTurns: readonly TranscriptTurn[];
  /** History plus observed outgoing turns awaiting authoritative history. */
  readonly displayTurns: readonly TranscriptTurn[];
  readonly activeTurnSnapshot: TranscriptTurn | null;
  readonly turnStatus: TurnStatus;
};

// ── ChatHistory ────────────────────────────────────────────────────────────────

export type ChatHistory = {
  /** All committed turns. Reactive: reading inside a memo/effect tracks identity changes. */
  get(): readonly TranscriptTurn[];
  /**
   * Replace the entire committed history and reset activeTurn.
   * Rebuilds the id map. Prefer for initial load / session replay.
   */
  seed(turns: readonly TranscriptTurn[]): void;
  /** Replace history, preserving the live turn unless that same turn is now committed. */
  replace(turns: readonly TranscriptTurn[]): void;
  /**
   * Prepend older turns before the current committed history (pagination).
   * Stable object references required — identity-keyed caches key by ref.
   * Rebuilds the id map (O(total)).
   */
  prepend(turns: readonly TranscriptTurn[]): void;
  /**
   * Append turns after the current committed history (commit path / bulk add).
   * Patches the id map incrementally (O(new)).
   */
  append(turns: readonly TranscriptTurn[]): void;
};

// ── ActiveTurn ─────────────────────────────────────────────────────────────────

export type ActiveTurn = {
  /**
   * The current desired snapshot — the full intended turn state, including any
   * text that may still be buffered in an overlying smoother. Callers that want
   * to extend the turn should read from here.
   */
  get(): TranscriptTurn | null;
  /**
   * Replace the active turn with a full snapshot and set the status.
   *
   * Uses reconcile(key:'id') so in-place text growth only patches the changed
   * message node (O(activeTurn), not O(total)).
   *
   * - Pass `null` to clear the turn (e.g. after commit).
   * - Stable item `id` fields are required for reconcile to work correctly.
   * - The host is authoritative; chat-ui does not assume it is the sole writer.
   */
  set(turn: TranscriptTurn | null, _status?: TurnStatus): void;
  commit(status?: 'done' | 'cancelled'): void;
};

// ── TranscriptApi ──────────────────────────────────────────────────────────────

export type TranscriptApi = {
  /** Imperative history write surface (seed / prepend / append). */
  history: ChatHistory;
  /**
   * Seed cached turns for instant cold-open display before any live snapshot or
   * authoritative page has arrived. Leaves generation/revision unset so the first
   * authoritative `applyPage` replaces the cached turns atomically.
   * Returns `false` (no-op) if turns are empty or live/authoritative state already exists.
   */
  seedCachedTurns(turns: readonly TranscriptTurn[]): boolean;
  /** True while displayed turns come from `seedCachedTurns` and await authoritative history. */
  readonly isCached: boolean;
  /** Apply a coherent live snapshot. Returns whether history needs catching up. */
  observe(snapshot: TranscriptSnapshot | null, suspended?: boolean): boolean;
  /** Merge only the page's authoritative range; reject obsolete responses. */
  applyPage(page: HistoryPage): boolean;
  readonly needsHistory: boolean;
  /** Controlled active-turn write surface (set / commit). */
  activeTurn: ActiveTurn;
  /** Reactive read facade — consumed by ChatRoot and helpers. */
  readonly state: TranscriptState;
  /** Returns the transcript item with the given id, or undefined if not found. */
  findItemById(id: string): ChatItem | undefined;
  /** Clear all state (e.g. at the start of a replay). */
  reset(): void;
};

// ── Helpers ────────────────────────────────────────────────────────────────────

function finalizeCompatItem(item: ChatItem): ChatItem {
  if (item.kind === 'message' && 'streaming' in item) {
    return { ...item, streaming: false } as ChatItem;
  }
  if ('status' in item && item.status === 'running') return { ...item, status: 'done' } as ChatItem;
  if (item.kind === 'plan') return { ...item, streaming: false } as ChatItem;
  return item;
}

function assertOrderedTurns(turns: readonly TranscriptTurn[], source: string): void {
  if (!import.meta.env.DEV) return;
  for (let i = 1; i < turns.length; i++) {
    if (turns[i - 1].seq > turns[i].seq) {
      console.error(
        `[chat-ui] ${source} received out-of-order TranscriptTurn seq values: ` +
          `${turns[i - 1].id} (${turns[i - 1].seq}) before ${turns[i].id} (${turns[i].seq}).`
      );
      return;
    }
  }
}

function assertOrderedItems(turn: TranscriptTurn): void {
  if (!import.meta.env.DEV) return;
  for (let i = 1; i < turn.items.length; i++) {
    const prevSeq = (turn.items[i - 1] as { seq?: number }).seq ?? 0;
    const nextSeq = (turn.items[i] as { seq?: number }).seq ?? 0;
    if (prevSeq > nextSeq) {
      console.error(
        `[chat-ui] turn "${turn.id}" received out-of-order item seq values: ` +
          `${turn.items[i - 1].id} (${prevSeq}) before ${turn.items[i].id} (${nextSeq}).`
      );
      return;
    }
  }
}

// ── Factory ───────────────────────────────────────────────────────────────────

export function createTranscript(): TranscriptApi {
  // Committed items are immutable after placement — only ever swapped as a whole
  // array identity (seed/prepend/append). A plain signal gives coarse tracking
  // with zero store-proxy overhead on the hot measure/render path.
  const [committed, setCommitted] = createSignal<readonly TranscriptTurn[]>([]);

  const [retained, setRetained] = createSignal<readonly TranscriptTurn[]>([]);
  let displayedHistory: readonly TranscriptTurn[] | undefined;
  let displayedRetained: readonly TranscriptTurn[] | undefined;
  let displayed: readonly TranscriptTurn[] = [];
  const display = () => {
    const history = committed();
    const outgoing = retained();
    if (displayedHistory !== history || displayedRetained !== outgoing) {
      const pending = outgoing.filter((turn) => !history.some((entry) => entry.id === turn.id));
      displayed = pending.length ? [...history, ...pending].sort((a, b) => a.seq - b.seq) : history;
      displayedHistory = history;
      displayedRetained = outgoing;
    }
    return displayed;
  };
  let head: TranscriptSnapshot | undefined;
  let finalHead = false;
  let unavailable = true;
  let cached = false;
  let historyGeneration: string | undefined;
  let displayGeneration: string | undefined;
  let appliedRevision = -1;
  const retiredGenerations = new Set<string>();

  // activeTurn + turnStatus mutate in place during streaming; fine-grained
  // store tracking is warranted here.
  const [live, setLive] = createStore<{
    activeTurn: TranscriptTurn | null;
    turnStatus: TurnStatus;
  }>({
    activeTurn: null,
    turnStatus: 'done',
  });

  // Expose the TranscriptState shape via getters. committed() is read in the
  // getter so createMemo/createEffect readers re-run on identity changes.
  // live.activeTurn/live.turnStatus retain fine-grained reactivity.
  const state: TranscriptState = {
    get committedTurns() {
      return committed();
    },
    get displayTurns() {
      return display();
    },
    get activeTurnSnapshot() {
      return live.activeTurn;
    },
    get turnStatus() {
      return live.turnStatus;
    },
  };

  // item id → committed item map; rebuilt on history mutations.
  const itemMap = new Map<string, ChatItem>();
  const committedIds = new Set<string>();

  const rebuildItemMap = (turns: readonly TranscriptTurn[]): void => {
    itemMap.clear();
    committedIds.clear();
    for (const turn of turns) {
      committedIds.add(turn.id);
      assertOrderedItems(turn);
      for (const item of turn.items) {
        if (import.meta.env.DEV && itemMap.has(item.id)) {
          console.error(
            `[chat-ui] duplicate ChatItem id "${item.id}" in turn "${turn.id}" — ` +
              'item ids must be unique across the entire transcript. ' +
              'This will corrupt id-keyed lookups (heightmap, scroll anchor, reconcile).'
          );
        }
        itemMap.set(item.id, item as ChatItem);
      }
    }
  };

  // ── history ─────────────────────────────────────────────────────────────────

  const history: ChatHistory = {
    get() {
      return committed();
    },

    seed(turns) {
      assertOrderedTurns(turns, 'history.seed');
      cached = false;
      batch(() => {
        setCommitted(turns);
        setRetained([]);
        setLive({ activeTurn: null, turnStatus: 'done' });
      });
      rebuildItemMap(turns);
    },

    replace(turns) {
      assertOrderedTurns(turns, 'history.replace');
      cached = false;
      rebuildItemMap(turns);
      batch(() => {
        setCommitted(turns);
        setRetained((previous) =>
          previous.filter((entry) => !turns.some((turn) => turn.id === entry.id))
        );
        if (live.activeTurn && turns.some((turn) => turn.id === live.activeTurn?.id)) {
          setLive({ activeTurn: null, turnStatus: 'done' });
        }
      });
    },

    prepend(turns) {
      if (turns.length === 0) return;
      setCommitted((prev) => {
        const next = [...turns, ...prev];
        assertOrderedTurns(next, 'history.prepend');
        return next;
      });
      rebuildItemMap(committed());
    },

    append(turns) {
      if (turns.length === 0) return;
      setCommitted((prev) => {
        const next = [...prev, ...turns];
        assertOrderedTurns(next, 'history.append');
        return next;
      });
      rebuildItemMap(committed());
    },
  };

  // ── activeTurn ──────────────────────────────────────────────────────────────

  const activeTurnApi: ActiveTurn = {
    get() {
      return live.activeTurn;
    },

    set(turn, status) {
      // A trailing live delivery cannot resurrect a turn history already acknowledged.
      if (turn && !cached && committedIds.has(turn.id)) return;
      batch(() => {
        if (live.activeTurn && live.activeTurn.id !== turn?.id) {
          // Preserve exactly what was observed: settlement and running tool outcomes
          // are facts only the runtime can supply, not inferred from a handoff.
          const outgoing = structuredClone(unwrap(live.activeTurn));
          setRetained((previous) => [
            ...previous.filter((entry) => entry.id !== outgoing.id),
            outgoing,
          ]);
        }
        if (turn === null) {
          setLive({ activeTurn: null, turnStatus: 'done' });
        } else {
          assertOrderedItems(turn);
          setLive('turnStatus', status ?? 'generating');
          // Own the mutable Solid store; never reconcile into a source/Wire snapshot.
          setLive('activeTurn', reconcile(structuredClone(unwrap(turn)), { key: 'id' }));
        }
      });
    },

    commit(status = 'done') {
      const raw = live.activeTurn;
      if (!raw) return;
      const turn = {
        ...(unwrap(raw) as TranscriptTurn),
        items: (unwrap(raw).items as ChatItem[]).map((item) =>
          finalizeCompatItem(item)
        ) as TranscriptTurn['items'],
        outcome: { kind: status },
      } satisfies TranscriptTurn;
      batch(() => {
        history.append([turn]);
        setLive({ activeTurn: null, turnStatus: status });
      });
    },
  };

  return {
    history,
    seedCachedTurns(turns) {
      if (
        turns.length === 0 ||
        historyGeneration !== undefined ||
        head !== undefined ||
        committed().length > 0 ||
        live.activeTurn !== null
      ) {
        return false;
      }
      assertOrderedTurns(turns, 'seedCachedTurns');
      cached = true;
      rebuildItemMap(turns);
      batch(() => {
        setCommitted(turns);
        setRetained([]);
      });
      return true;
    },
    get isCached() {
      return cached;
    },
    observe(snapshot, suspended = false) {
      if (snapshot === null) {
        unavailable = true;
        activeTurnApi.set(null);
        return false;
      }
      if (retiredGenerations.has(snapshot.generation)) return false;
      if (
        head?.generation === snapshot.generation &&
        snapshot.historyRevision < head.historyRevision
      )
        return false;
      const previous = head;
      const wasUnavailable = unavailable;
      unavailable = false;
      if (head && head.generation !== snapshot.generation) retiredGenerations.add(head.generation);
      head = snapshot;
      finalHead = suspended;
      displayGeneration ??= snapshot.generation;
      // Keep the prior generation visible until replacement history is ready.
      if (displayGeneration === snapshot.generation) {
        const turn = snapshot.activeTurn;
        activeTurnApi.set(
          turn && turn.seq > (snapshot.lastCommittedTurnSeq ?? -Infinity) ? turn : null
        );
        if (finalHead && !cached) {
          // A suspended, readable transcript is final. Unlike a transient null
          // snapshot, it can revoke an optimistic turn (including a provider echo).
          const end = snapshot.lastCommittedTurnSeq ?? -Infinity;
          setRetained((turns) => turns.filter((entry) => entry.seq <= end));
          if (committed().some((entry) => entry.seq > end))
            history.replace(committed().filter((entry) => entry.seq <= end));
        }
      }
      return (
        (snapshot.generation !== historyGeneration || snapshot.historyRevision > appliedRevision) &&
        (finalHead ||
          cached ||
          (previous
            ? wasUnavailable ||
              previous.generation !== snapshot.generation ||
              previous.historyRevision !== snapshot.historyRevision
            : historyGeneration !== undefined))
      );
    },
    applyPage(page) {
      if (page.kind === 'unavailable') return false;
      const position = page.position;
      if (
        retiredGenerations.has(position.generation) ||
        (finalHead && head && position.historyRevision < head.historyRevision) ||
        (head && position.generation !== head.generation)
      )
        return false;
      const newGeneration = historyGeneration !== position.generation;
      if (!newGeneration && position.historyRevision < appliedRevision) return false;
      const { fromSeq, beforeSeq } = page.coverage;
      const covered = (turn: TranscriptTurn) =>
        (fromSeq === null || turn.seq >= fromSeq) && (beforeSeq === null || turn.seq < beforeSeq);
      const next = new Map(
        (newGeneration ? [] : committed())
          .filter((turn) => !covered(turn))
          .map((turn) => [turn.id, turn])
      );
      for (const turn of page.turns) next.set(turn.id, turn);
      batch(() => {
        if (displayGeneration !== undefined && displayGeneration !== position.generation) {
          retiredGenerations.add(displayGeneration);
          setRetained([]);
          setLive({ activeTurn: null, turnStatus: 'done' });
        } else {
          setRetained((previous) =>
            previous.filter(
              (turn) => !covered(turn) || turn.seq > (position.lastCommittedTurnSeq ?? -Infinity)
            )
          );
        }
        displayGeneration = position.generation;
        historyGeneration = position.generation;
        appliedRevision = position.historyRevision;
        history.replace([...next.values()].sort((a, b) => a.seq - b.seq));
        if (head && !unavailable) {
          const turn = head.activeTurn;
          activeTurnApi.set(
            turn &&
              turn.seq >
                Math.max(
                  head.lastCommittedTurnSeq ?? -Infinity,
                  position.lastCommittedTurnSeq ?? -Infinity
                )
              ? turn
              : null
          );
        }
      });
      return true;
    },
    get needsHistory() {
      return (
        !unavailable &&
        !!head &&
        (head.generation !== historyGeneration || head.historyRevision > appliedRevision)
      );
    },
    activeTurn: activeTurnApi,
    state,

    findItemById(id) {
      const committedItem = itemMap.get(id);
      if (committedItem) return committedItem;
      const retainedItem = retained()
        .flatMap((turn) => turn.items)
        .find((item) => item.id === id);
      if (retainedItem) return retainedItem;
      const at = live.activeTurn;
      if (at) {
        for (const item of at.items) {
          if (item.id === id) return item as ChatItem;
        }
      }
      return undefined;
    },

    reset() {
      batch(() => {
        setCommitted([]);
        setRetained([]);
        head = undefined;
        finalHead = false;
        unavailable = true;
        cached = false;
        historyGeneration = undefined;
        displayGeneration = undefined;
        appliedRevision = -1;
        retiredGenerations.clear();
        setLive({ activeTurn: null, turnStatus: 'done' });
      });
      itemMap.clear();
      committedIds.clear();
    },
  };
}

import { action, computed, makeObservable, observable, reaction, untracked } from 'mobx';
import { PaneStore } from '@core/primitives/workbench-shell/browser/tabs/pane-store';
import type { OpenTarget, TabViewContext } from './core/tab-provider';
import type {
  AnyTabProvider,
  KindOf,
  OpenArgsOf,
  TabOpenOptions,
  TabRegistry,
} from './core/tab-provider-registry';
import { parsePaneDropTargetId, type SplitSide } from './pane-drop-target';
import type { PaneLayoutSnapshotMemento, TabGroupsSnapshot } from './persistence';

const MAX_PANE_COUNT = 8;

type PreHydrationOpen = {
  kind: string;
  args: Record<string, unknown>;
  config?: TabOpenOptions;
  tabId?: string;
  released: boolean;
};

export interface Pane<R extends TabRegistry = TabRegistry> {
  paneId: string;
  pane: PaneStore<R>;
}

export interface PaneDropDestination {
  paneId: string;
  insertBeforeTabId?: string;
}

/**
 * Owns the ordered array of per-pane PaneStore instances and the active
 * pane. Pixel sizes are library-owned (sync contract): the split-pane view
 * persists them through the shared layout storage, never through this store.
 *
 * Cross-pane concerns handled here:
 * - mount:'single' cardinality — at most one tab per dedupKey across ALL panes
 * - Tab move (detachTab + adoptEntry) — resource survives unchanged, no lifecycle calls
 * - target routing — 'active', 'left', 'right', { paneId }
 */
export class PaneLayoutStore<R extends TabRegistry = TabRegistry> {
  readonly groups: Pane<R>[] = [];
  activePaneId: string;

  /**
   * True when the owning task view is the currently active route.
   * Stored as an observable.box so it is reactive before makeObservable runs,
   * allowing the per-pane onActivate reactions (fireImmediately) to track it
   * correctly during pane construction.
   */
  private readonly _isViewActiveBox = observable.box(false);

  /** Expose as a plain getter for external consumers (e.g. tests, VM). */
  get isViewActive(): boolean {
    return this._isViewActiveBox.get();
  }

  private readonly _registry: R;
  private readonly _ctx: TabViewContext;
  private readonly _snapshotMemento: PaneLayoutSnapshotMemento | undefined;
  private _persistDisposer: (() => void) | null = null;
  private readonly _autoCloseDisposers = new Map<string, () => void>();
  private readonly _onActiveTabChange: ((tabId: string | undefined) => void) | undefined;
  private readonly _onPaneDestroyed: ((paneId: string) => void) | undefined;
  private readonly _activeTabDisposer: () => void;
  private _hydrating = false;
  private _hydrationPromise: Promise<boolean> | null = null;
  private _hydrationComplete = false;
  private _disposed = false;
  private readonly _preHydrationOpens: PreHydrationOpen[] = [];
  private readonly _pendingOpens: PreHydrationOpen[] = [];

  constructor(
    registry: R,
    ctx: TabViewContext,
    snapshotMemento?: PaneLayoutSnapshotMemento,
    opts?: {
      onActiveTabChange?: (tabId: string | undefined) => void;
      /**
       * Called when a pane group is destroyed (user close or auto-close), so
       * the owner can drop the group's persisted layout-storage entries. Not
       * called for the fresh constructor pane replaced during snapshot
       * restore, nor on dispose (the view is going away, not the groups).
       */
      onPaneDestroyed?: (paneId: string) => void;
    }
  ) {
    this._registry = registry;
    this._ctx = ctx;
    this._snapshotMemento = snapshotMemento;
    this._onActiveTabChange = opts?.onActiveTabChange;
    this._onPaneDestroyed = opts?.onPaneDestroyed;

    const initial = this._createPane();
    this.groups.push(initial);
    this.activePaneId = initial.paneId;

    makeObservable(this, {
      groups: observable,
      activePaneId: observable,
      isViewActive: computed,
      focusedPane: computed,
      canInsertPane: computed,
      splitRight: action,
      insertPane: action,
      closePane: action,
      moveTab: action,
      handleDragEnd: action,
      materializeDropDestination: action,
      setActiveGroup: action,
      setViewActive: action,
      restoreSnapshot: action,
      open: action,
    });

    // Push focused pane's active tab changes to the history callback.
    this._activeTabDisposer = reaction(
      () => this.focusedPane.resolvedActiveTabId,
      (tabId) => this._onActiveTabChange?.(tabId),
      { fireImmediately: true }
    );
  }

  setViewActive(active: boolean): void {
    this._isViewActiveBox.set(active);
  }

  get focusedPane(): PaneStore<R> {
    return this.groups.find((g) => g.paneId === this.activePaneId)?.pane ?? this.groups[0].pane;
  }

  get canInsertPane(): boolean {
    return this.groups.length < MAX_PANE_COUNT;
  }

  splitRight(): void {
    if (!this.canInsertPane) return;

    const focusedIndex = this.groups.findIndex((g) => g.paneId === this.activePaneId);
    const sourceGroup = this.groups[focusedIndex === -1 ? 0 : focusedIndex];

    if (sourceGroup.pane.tabOrder.length < 2) return;
    const activeTabId = sourceGroup.pane.resolvedActiveTabId;
    if (!activeTabId) return;

    const newGroup = this._createPane();
    const insertAt = focusedIndex === -1 ? this.groups.length : focusedIndex + 1;
    this.groups.splice(insertAt, 0, newGroup);

    this.moveTab(activeTabId, sourceGroup.paneId, newGroup.paneId);
  }

  insertPane(relativeToPaneId: string, side: SplitSide): string | undefined {
    if (!this.canInsertPane) return undefined;
    const index = this.groups.findIndex((g) => g.paneId === relativeToPaneId);
    if (index === -1) return undefined;

    const newGroup = this._createPane();
    this.groups.splice(side === 'left' ? index : index + 1, 0, newGroup);
    return newGroup.paneId;
  }

  closePane(paneId: string): void {
    if (this.groups.length <= 1) return;

    const index = this.groups.findIndex((g) => g.paneId === paneId);
    if (index === -1) return;

    const closing = this.groups[index];
    const adjacentIndex = index < this.groups.length - 1 ? index + 1 : index - 1;
    const adjacent = this.groups[adjacentIndex];

    this._autoCloseDisposers.get(paneId)?.();
    this._autoCloseDisposers.delete(paneId);

    closing.pane.dispose();

    this.groups.splice(index, 1);

    if (this.activePaneId === paneId) {
      this.activePaneId = adjacent.paneId;
    }

    this._onPaneDestroyed?.(paneId);
  }

  /**
   * Moves a tab between panes by detaching it (no dispose) and adopting it
   * in the target pane (no initialize). The resource instance is unchanged.
   */
  moveTab(tabId: string, fromPaneId: string, toPaneId: string, insertBeforeTabId?: string): void {
    if (fromPaneId === toPaneId) return;
    const fromGroup = this.groups.find((g) => g.paneId === fromPaneId);
    const toGroup = this.groups.find((g) => g.paneId === toPaneId);
    if (!fromGroup || !toGroup) return;

    const detached = fromGroup.pane.detachTab(tabId);
    if (!detached) return;

    toGroup.pane.adoptEntry(detached.entry, detached.resource, {
      insertBeforeTabId,
      activate: true,
    });
    this.activePaneId = toPaneId;
  }

  handleDragEnd(draggedTabId: string, overId: string): void {
    const fromGroup = this.groups.find((g) => g.pane.entries.has(draggedTabId));
    if (!fromGroup) return;

    const destination = this.materializeDropDestination(overId, draggedTabId);
    if (!destination) return;

    if (destination.paneId === fromGroup.paneId) {
      const fromTabIds = fromGroup.pane.resolvedTabs.map((t) => t.tabId);
      const fromIdx = fromTabIds.indexOf(draggedTabId);
      if (fromIdx === -1) return;
      const toIdx = destination.insertBeforeTabId
        ? fromTabIds.indexOf(destination.insertBeforeTabId)
        : fromTabIds.length - 1;
      if (toIdx !== -1) fromGroup.pane.reorderTabs(fromIdx, toIdx);
      return;
    }

    this.moveTab(draggedTabId, fromGroup.paneId, destination.paneId, destination.insertBeforeTabId);
  }

  canSplitAt(targetPaneId: string, side: SplitSide, sourceTabId?: string): boolean {
    if (!this.canInsertPane) return false;
    const targetIndex = this.groups.findIndex((group) => group.paneId === targetPaneId);
    if (targetIndex === -1) return false;

    const fromGroup = sourceTabId
      ? this.groups.find((group) => group.pane.entries.has(sourceTabId))
      : undefined;
    if (!fromGroup || fromGroup.pane.tabOrder.length !== 1) return true;

    const insertAt = side === 'left' ? targetIndex : targetIndex + 1;
    const fromIndex = this.groups.indexOf(fromGroup);
    return insertAt !== fromIndex && insertAt !== fromIndex + 1;
  }

  /**
   * Materializes one pane destination for a DnD target. Split targets create the
   * pane here, keeping creation, cap fallback, and no-op policy in one module.
   */
  materializeDropDestination(overId: string, sourceTabId?: string): PaneDropDestination | null {
    const paneTarget = parsePaneDropTargetId(overId);
    if (!paneTarget) {
      const tabGroup = this.groups.find((group) => group.pane.entries.has(overId));
      return tabGroup ? { paneId: tabGroup.paneId, insertBeforeTabId: overId } : null;
    }

    const targetExists = this.groups.some((group) => group.paneId === paneTarget.paneId);
    if (!targetExists) return null;
    if (paneTarget.kind !== 'split') return { paneId: paneTarget.paneId };

    const sourcePaneId = sourceTabId
      ? this.groups.find((group) => group.pane.entries.has(sourceTabId))?.paneId
      : undefined;
    if (!this.canSplitAt(paneTarget.paneId, paneTarget.side, sourceTabId)) {
      return this.canInsertPane || paneTarget.paneId === sourcePaneId
        ? null
        : { paneId: paneTarget.paneId };
    }

    const newPaneId = this.insertPane(paneTarget.paneId, paneTarget.side);
    return newPaneId ? { paneId: newPaneId } : null;
  }

  setActiveGroup(paneId: string): void {
    if (this.groups.some((g) => g.paneId === paneId)) {
      this.activePaneId = paneId;
    }
  }

  /**
   * The single public open entry point.
   *
   * `kind` selects the provider; `args` are the domain open-args (the "searchParams");
   * `config` carries engine routing flags:
   *   preview      – open as a preview tab (replaced on next preview open)
   *   overrideState – when single-mount hit, replace the existing tab's state
   *   target       – which pane to open into ('active' | 'left' | 'right' | {paneId})
   *
   * For single-mount providers, scans all panes for an existing dedupKey match
   * and focuses it (with optional state override) instead of opening a new tab.
   * When callers provide an explicit pane target, the existing tab is moved
   * there so drag/drop placement intent is preserved without reinitializing
   * the resource.
   *
   * For multi providers, routes directly to the target pane.
   */
  open<K extends KindOf<R>>(kind: K, args: OpenArgsOf<R, K>, config?: TabOpenOptions): void;
  /** Untyped overload used internally (handles, fallback from unknown registries). */
  open(kind: string, args: Record<string, unknown>, config?: TabOpenOptions): void;
  open(kind: string, args: Record<string, unknown>, config?: TabOpenOptions): void {
    if (this._disposed) return;
    const tracked = !this._hydrationComplete;
    const request = tracked ? { kind, args, config, released: false } : undefined;
    if (request) this._preHydrationOpens.push(request);
    if (this._hydrating) {
      if (request) this._pendingOpens.push(request);
      return;
    }
    this._openRecorded(request ?? { kind, args, config, released: true });
  }

  private _openRecorded(request: PreHydrationOpen): void {
    const before = this._tabIds();
    this._openNow(request.kind, request.args, request.config);
    request.released = true;
    request.tabId =
      [...this._tabIds()].find((id) => !before.has(id)) ?? this.focusedPane.resolvedActiveTabId;
  }

  private _openNow(kind: string, args: Record<string, unknown>, config?: TabOpenOptions): void {
    const previewFlag = !!config?.preview;
    const overrideStateFlag = !!config?.overrideState;
    const resolvedTarget: OpenTarget = config?.target ?? 'active';
    const explicitTargetPaneId =
      typeof resolvedTarget === 'object' && 'paneId' in resolvedTarget
        ? resolvedTarget.paneId
        : undefined;

    if (!this._registry.has(kind)) {
      console.warn(`[PaneLayoutStore] Unknown tab kind: ${kind}`);
      return;
    }
    const def = this._registry.get(kind) as AnyTabProvider;

    // Compute initial state via onBeforeOpen or fall back to args directly.
    const initialState: unknown = def.onBeforeOpen
      ? def.onBeforeOpen(args as never, this._ctx)
      : (args as unknown);
    if (initialState === null) return; // aborted by onBeforeOpen

    // Single-mount: check ALL panes for an existing resourceKey match.
    if ((def.mount ?? 'multi') === 'single') {
      const key = def.resourceKey(initialState as never);
      for (const g of this.groups) {
        const existing = g.pane.findSingleMountEntry(kind, key);
        if (existing) {
          const explicitTargetGroup = explicitTargetPaneId
            ? this.groups.find((group) => group.paneId === explicitTargetPaneId)
            : undefined;
          if (explicitTargetGroup && explicitTargetGroup.paneId !== g.paneId) {
            if (!previewFlag) existing.isPreview = false;
            if (overrideStateFlag) existing.state = initialState;
            this.moveTab(existing.tabId, g.paneId, explicitTargetGroup.paneId);
            return;
          }

          this.setActiveGroup(g.paneId);
          if (!previewFlag) existing.isPreview = false;
          if (overrideStateFlag) existing.state = initialState;
          g.pane.setActiveTab(existing.tabId);
          return;
        }
      }
    }

    // Route to the target pane.
    const targetPane = this._resolveTargetPane(resolvedTarget);
    targetPane.openWithState(kind, initialState, {
      isPreview: previewFlag,
      overrideState: overrideStateFlag,
    });
  }

  /** Returns true if any pane has a tab of the given kind + resourceKey open. */
  isOpen(kind: string, key: string): boolean {
    return this.groups.some((g) => g.pane.hasOpenKey(kind, key));
  }

  /** Returns true if the active tab in the focused pane matches kind + resourceKey. */
  isActiveInFocusedPane(kind: string, key: string): boolean {
    return this.focusedPane.activeMatches(kind, key);
  }

  /** Returns true if any pane's active tab matches kind + resourceKey. */
  isActiveInAnyPane(kind: string, key: string): boolean {
    return this.groups.some((g) => g.pane.activeMatches(kind, key));
  }

  get snapshot(): TabGroupsSnapshot {
    return {
      groups: this.groups.map((g) => ({
        groupId: g.paneId,
        tabManager: g.pane.snapshot,
      })),
      activeGroupId: this.activePaneId,
    };
  }

  restoreSnapshot(snapshot: TabGroupsSnapshot): void {
    for (const group of this.groups) group.pane.dispose();
    this.groups.splice(0, this.groups.length);

    for (const g of snapshot.groups) {
      const pane = this._createPaneStore(g.groupId);
      pane.restoreSnapshot(g.tabManager);
      this.groups.push({ paneId: g.groupId, pane });
      this._registerAutoClose(g.groupId, pane);
    }

    this.activePaneId = snapshot.groups.some((g) => g.groupId === snapshot.activeGroupId)
      ? snapshot.activeGroupId
      : (snapshot.groups[0]?.groupId ?? this.activePaneId);
  }

  prepareHydration(): void {
    if (!this._disposed) this._hydrating = true;
  }

  /** Releases opens queued while the owning task was loading. */
  releasePendingOpens(): void {
    if (this._disposed) {
      this._pendingOpens.length = 0;
      return;
    }
    this._hydrating = false;
    this._replayPendingOpens();
  }

  /**
   * Restores the persisted snapshot from the memento, resolving true when a
   * stored layout was applied. Awaiting the memento's `ready` makes restore
   * ordering a store guarantee: a hydrate() racing a slow memento hydration
   * waits for the stored value instead of silently skipping the restore.
   */
  async hydrate(): Promise<boolean> {
    if (this._hydrationPromise) return this._hydrationPromise;
    this.prepareHydration();
    this._hydrationPromise = (async () => {
      let restored = false;
      try {
        const memento = this._snapshotMemento;
        if (memento) {
          await memento.ready;
          if (!this._disposed && memento.hasStoredValue) {
            const snapshot = memento.read();
            if (snapshot.groups.length !== 0) {
              this._dropClosedPreHydrationOpens();
              this.restoreSnapshot(snapshot);
              restored = true;
            }
          }
        }
        return restored;
      } finally {
        this._hydrating = false;
        if (!this._disposed) {
          this._replayPreHydrationOpens(restored);
          this._pendingOpens.length = 0;
          this._preHydrationOpens.length = 0;
          this._hydrationComplete = true;
        } else {
          this._pendingOpens.length = 0;
          this._preHydrationOpens.length = 0;
        }
      }
    })();
    return this._hydrationPromise;
  }

  /** Starts persisting snapshot changes. Call after hydrate() so the baseline
   * does not trigger a spurious save. */
  startPersistence(): void {
    const memento = this._snapshotMemento;
    if (!memento) return;
    this._persistDisposer?.();
    this._persistDisposer = memento.autoPersist(() => {
      const snapshot = this.snapshot;
      // Carry document fields the store does not own (the schema version tag)
      // without tracking the memento's own value in this reaction.
      return { ...untracked(() => memento.read()), ...snapshot };
    });
  }

  stopPersistence(): void {
    this._persistDisposer?.();
    this._persistDisposer = null;
  }

  dispose(): void {
    this._disposed = true;
    this._hydrating = false;
    this._pendingOpens.length = 0;
    this._preHydrationOpens.length = 0;
    this._activeTabDisposer();
    this.stopPersistence();
    for (const disposer of this._autoCloseDisposers.values()) {
      disposer();
    }
    this._autoCloseDisposers.clear();
    for (const { pane } of this.groups) {
      pane.dispose();
    }
  }

  private _replayPendingOpens(): void {
    const pending = this._pendingOpens.splice(0);
    for (const request of pending) {
      try {
        this._openRecorded(request);
      } catch (error) {
        console.warn('[PaneLayoutStore] Failed to replay a tab open after hydration', error);
      }
    }
  }

  private _replayPreHydrationOpens(restored: boolean): void {
    for (const request of this._preHydrationOpens) {
      if (!restored && request.released) continue;
      try {
        this._openRecorded(request);
      } catch (error) {
        console.warn('[PaneLayoutStore] Failed to replay a tab open after hydration', error);
      }
    }
  }

  private _dropClosedPreHydrationOpens(): void {
    const openTabIds = this._tabIds();
    for (let index = this._preHydrationOpens.length - 1; index >= 0; index--) {
      const request = this._preHydrationOpens[index]!;
      if (request.released && request.tabId && !openTabIds.has(request.tabId)) {
        this._preHydrationOpens.splice(index, 1);
      }
    }
  }

  private _tabIds(): Set<string> {
    return new Set(this.groups.flatMap(({ pane }) => pane.tabOrder));
  }

  /**
   * Resolve a target to an existing or newly-split PaneStore.
   * 'active' => focused pane
   * 'right'  => pane immediately after focused (split if needed and below max)
   * 'left'   => pane immediately before focused (split if needed and below max)
   * { paneId } => specific pane (falls back to focused if not found)
   */
  private _resolveTargetPane(target: OpenTarget): PaneStore<R> {
    if (target === 'active') return this.focusedPane;

    if (typeof target === 'object' && 'paneId' in target) {
      return this.groups.find((g) => g.paneId === target.paneId)?.pane ?? this.focusedPane;
    }

    // 'left' or 'right' — find adjacent pane, splitting if needed.
    const focusedIndex = this.groups.findIndex((g) => g.paneId === this.activePaneId);
    const idx = focusedIndex === -1 ? 0 : focusedIndex;
    const adjacentIndex = target === 'right' ? idx + 1 : idx - 1;

    const existing = this.groups[adjacentIndex];
    if (existing) {
      this.activePaneId = existing.paneId;
      return existing.pane;
    }

    // Need to split.
    if (!this.canInsertPane) return this.focusedPane;
    const newGroup = this._createPane();
    const insertAt = target === 'right' ? idx + 1 : idx;
    this.groups.splice(insertAt, 0, newGroup);
    this.activePaneId = newGroup.paneId;
    return newGroup.pane;
  }

  private _createPane(): Pane<R> {
    const paneId = crypto.randomUUID();
    const pane = this._createPaneStore(paneId);
    this._registerAutoClose(paneId, pane);
    return { paneId, pane };
  }

  private _createPaneStore(_paneId: string): PaneStore<R> {
    return new PaneStore<R>(this._registry, this._ctx, {
      layoutOpener: (kind, args, config) => this.open(kind, args, config),
      paneForTab: (id) => this.groups.find((group) => group.pane.entries.has(id))?.pane,
      paneForSingleMount: (kind, key) =>
        this.groups.find((group) => group.pane.findSingleMountEntry(kind, key))?.pane,
      isViewActive: () => this._isViewActiveBox.get(),
    });
  }

  private _registerAutoClose(paneId: string, pane: PaneStore<R>): void {
    const disposer = reaction(
      () => pane.tabOrder.length,
      (length) => {
        if (length === 0 && this.groups.length > 1) {
          this.closePane(paneId);
        }
      }
    );
    this._autoCloseDisposers.set(paneId, disposer);
  }
}

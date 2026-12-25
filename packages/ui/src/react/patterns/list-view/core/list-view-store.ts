import { computed, makeObservable, observable, reaction, runInAction } from 'mobx';
import type { ListViewSection } from '../virtual-list';
import { FilterSlice } from './capabilities/filter';
import { PaginationSlice } from './capabilities/pagination';
import { SearchSlice } from './capabilities/search';
import { SelectionSlice } from './capabilities/selection';
import { SortSlice } from './capabilities/sort';
import { groupItems, runSyncPipeline } from './pipeline';
import type { ExternalSelectionStore, ListViewSpec } from './types';

/**
 * ListViewStore — observable state container for a `createListView` instance.
 *
 * `rawItems` (reactive getter / observable array) →
 * `_syncResult` (computed) → `visibleItems` (computed).
 * Any change to a slice's observables triggers automatic re-derivation.
 */
export class ListViewStore<T, S extends ListViewSpec<any>> {
  // ── Observable state ──────────────────────────────────────────────────────

  status: 'idle' | 'loading' | 'error' = 'idle';
  error: unknown = undefined;

  // ── Slices ────────────────────────────────────────────────────────────────

  readonly search?: SearchSlice<T>;
  readonly filter?: FilterSlice<T, any>;
  readonly sort?: SortSlice<T, any>;
  readonly pagination?: PaginationSlice<any>;
  readonly selectionSlice?: SelectionSlice;
  readonly externalSelection?: ExternalSelectionStore;

  // ── Private ───────────────────────────────────────────────────────────────

  private readonly disposers: Array<() => void> = [];

  constructor(readonly spec: S) {
    if (spec.search) {
      this.search = new SearchSlice(spec.search);
    }
    if (spec.filter) {
      this.filter = new FilterSlice(spec.filter);
    }
    if (spec.sort) {
      this.sort = new SortSlice(spec.sort);
    }
    if (spec.pagination) {
      this.pagination = new PaginationSlice(spec.pagination, {
        onStart: (isInitialPage) => {
          if (!isInitialPage) return;
          runInAction(() => {
            this.status = 'loading';
            this.error = undefined;
          });
        },
        onSuccess: () => {
          runInAction(() => {
            this.status = 'idle';
            this.error = undefined;
          });
        },
        onError: (error) => {
          runInAction(() => {
            this.status = 'error';
            this.error = error;
          });
        },
      });
    }
    if (spec.selection) {
      if (spec.selection.kind === 'external') {
        this.externalSelection = spec.selection.store;
      } else {
        this.selectionSlice = new SelectionSlice();
      }
    }

    makeObservable(this, {
      status: observable,
      error: observable.ref,
      rawItems: computed,
      _syncResult: computed,
      visibleItems: computed,
      sections: computed,
      orderedIds: computed,
    });
  }

  // ── Computed pipeline ─────────────────────────────────────────────────────

  /**
   * The current source items. For sync sources, this is a reactive read that
   * automatically re-tracks when a getter function reads MobX observables.
   */
  get rawItems(): T[] {
    const src = this.spec.source;
    if (src.kind === 'sync') {
      return typeof src.items === 'function' ? src.items() : src.items;
    }
    return src.items();
  }

  /** Applies sync stages to `rawItems`. Recalculates automatically when any slice state changes. */
  get _syncResult(): T[] {
    return runSyncPipeline(this.spec, this.rawItems, {
      query: this.search?.activeQuery ?? '',
      filterModel: this.filter?.model,
      sortKey: this.sort?.key,
      sortDir: this.sort?.dir ?? 'asc',
    });
  }

  /** The final visible items after the full pipeline. Feed this to the virtualizer. */
  get visibleItems(): T[] {
    if (this.pagination) {
      return this.pagination.accumulatedItems;
    }
    return this._syncResult;
  }

  /**
   * Grouped sections derived from `visibleItems`.
   * Returns `undefined` when no `sections` spec is configured.
   */
  get sections(): ListViewSection<T>[] | undefined {
    if (!this.spec.sections) return undefined;
    const groups = groupItems(this.visibleItems, this.spec.sections.by, this.spec.sections.order);
    return groups.map((g) => ({ key: g.key, items: g.items }));
  }

  /** Flat ordered id list — source of truth for range selection across virtual rows. */
  get orderedIds(): string[] {
    const displayedItems = this.sections
      ? this.sections.flatMap((section) => section.items)
      : this.visibleItems;
    return displayedItems.map(this.spec.getItemId);
  }

  /**
   * Reloads a paginated list from its first page without changing search, filter, or sort state.
   * No-op without pagination — the owner of the source (e.g. React Query) handles refetching.
   */
  async reload(): Promise<void> {
    await this.pagination?.reload();
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Starts reactions and loads the first page. Called by `Root` on mount.
   * Do not call more than once.
   */
  initialize(): void {
    // External sources own fetching; mirror their status/error into the store
    // so the framework's loading/error slots route from `store.status`.
    if (this.spec.source.kind === 'external') {
      const source = this.spec.source;
      const dispose = reaction(
        () => ({ status: source.status(), error: source.error?.() }),
        ({ status, error }) => {
          runInAction(() => {
            this.status = status;
            this.error = status === 'error' ? error : undefined;
          });
        },
        { fireImmediately: true }
      );
      this.disposers.push(dispose);
    }

    // When search/filter/sort changes, reset pagination and load page 1.
    if (this.pagination) {
      const dispose = reaction(
        () => ({
          query: this.search?.activeQuery ?? '',
          filterModel: this.filter ? JSON.stringify(this.filter.model) : '',
          sortKey: this.sort?.key ?? '',
          sortDir: this.sort?.dir ?? 'asc',
        }),
        () => {
          this.pagination!.reset();
          void this.pagination!.loadMore();
        },
        { fireImmediately: true }
      );
      this.disposers.push(dispose);
    }
  }

  /** Stops all reactions and cancels in-flight requests. Called by `Root` on unmount. */
  dispose(): void {
    for (const d of this.disposers) d();
    this.disposers.length = 0;
    this.search?.dispose();
    this.pagination?.dispose();
  }
}

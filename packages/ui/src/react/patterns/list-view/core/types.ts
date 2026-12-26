import type * as React from 'react';
import type { Comparator } from '../comparators';

// ── Source ────────────────────────────────────────────────────────────────────

/**
 * Where list items come from.
 *
 * - `sync`: plain array or a reactive getter (e.g. `() => Array.from(store.items.values())`).
 *   If a getter is supplied and it reads MobX observables, `visibleItems` re-derives automatically.
 * - `external`: items *and* status/error mirror an externally owned fetcher (e.g. a
 *   React Query result via `useQueryListSource`). The view never fetches; the owner
 *   handles refetching, so `reload()` is a no-op. All getters are reactive reads —
 *   back them with MobX observables. Status uses the store's own vocabulary:
 *   `loading` only while there is no data yet (background refetches should stay
 *   `idle` so stale rows keep showing), `error` routes to `errorSlot` when the
 *   list is empty.
 */
export type ListSource<T> =
  | { kind: 'sync'; items: T[] | (() => T[]) }
  | {
      kind: 'external';
      items: () => T[];
      status: () => 'idle' | 'loading' | 'error';
      error?: () => unknown;
    };

// ── Search ────────────────────────────────────────────────────────────────────

/** Search capability: filters `rawItems` locally using `predicate`. */
export type SearchSpec<T> = {
  kind: 'sync';
  predicate: (item: T, query: string) => boolean;
  debounceMs?: number;
};

// ── Filter ────────────────────────────────────────────────────────────────────

/**
 * Filter model — a plain record of filter criteria; e.g. `{ status: 'open'; author: string[] }`.
 */
export type FilterModel = Record<string, unknown>;

/** Filter capability: filters `rawItems` locally using `apply`. */
export type FilterSpec<T, F extends FilterModel = FilterModel> = {
  kind: 'sync';
  initial: F;
  apply: (item: T, model: F) => boolean;
};

// ── Sort ──────────────────────────────────────────────────────────────────────

/**
 * Sort capability.
 *
 * `keys` is a keyed record of sort options; `compare` drives client-side sorting.
 */
export type SortSpec<T, K extends string = string> = {
  keys: Record<K, { label: string; compare?: Comparator<T> }>;
  initial: { key: K; dir: 'asc' | 'desc' };
};

// ── Sections ──────────────────────────────────────────────────────────────────

/**
 * Groups `visibleItems` into named sections after search/filter/sort.
 *
 * `order` sets the display order of known section keys; unknown keys are appended.
 * `header` overrides the default `ListView.SectionHeader` for each group.
 */
export type SectionsSpec<T> = {
  by: (item: T) => string;
  order?: string[];
  header?: (key: string, count: number) => React.ReactNode;
};

// ── Pagination ────────────────────────────────────────────────────────────────

/**
 * Infinite-scroll pagination.
 *
 * `loadMore` is called when the virtualizer reaches the end of the list.
 * Results are appended to the existing list.
 * Pass `null` as `cursor` for the first page.
 */
export type PaginationSpec<T> = {
  kind: 'infinite';
  loadMore: (
    cursor: string | null,
    signal: AbortSignal
  ) => Promise<{ items: T[]; nextCursor: string | null }>;
};

// ── Selection ─────────────────────────────────────────────────────────────────

/**
 * External selection store adapter.
 *
 * Implement this interface when you want to delegate selection to an existing
 * MobX store in your app (e.g. a `TaskViewStore`).  The `selectedIds` and `count`
 * properties must be MobX observables so that `observer`-wrapped rows react to changes.
 */
export interface ExternalSelectionStore {
  readonly selectedIds: ReadonlySet<string>;
  readonly count: number;
  isSelected(id: string): boolean;
  toggle(id: string, e?: React.MouseEvent | React.KeyboardEvent): void;
  selectRange(fromId: string, toId: string, orderedIds: string[]): void;
  selectAll(orderedIds: string[]): void;
  clear(): void;
}

/** Selection capability. */
export type SelectionSpec = { kind: 'multi' } | { kind: 'external'; store: ExternalSelectionStore };

// ── Full spec ─────────────────────────────────────────────────────────────────

/**
 * The complete specification passed to `createListView`.
 *
 * All capability fields are optional; only the returned object includes the
 * corresponding hook when the capability is present.
 */
export interface ListViewSpec<T> {
  /** Stable unique identifier for each item — used for selection and virtual keys. */
  getItemId: (item: T) => string;
  source: ListSource<T>;
  search?: SearchSpec<T>;
  filter?: FilterSpec<T, any>;
  sort?: SortSpec<T, any>;
  sections?: SectionsSpec<T>;
  pagination?: PaginationSpec<any>;
  selection?: SelectionSpec;
}

// ── Capability API surfaces ───────────────────────────────────────────────────

export interface SearchApi {
  /** Raw (immediate) query value — bind to the input. */
  query: string;
  setQuery: (query: string) => void;
  /** True while a debounce timer is pending or the list is loading. */
  isSearching: boolean;
}

export interface FilterApi<F extends FilterModel> {
  model: F;
  set: (patch: Partial<F>) => void;
  reset: () => void;
}

export interface SortApi<K extends string> {
  key: K;
  dir: 'asc' | 'desc';
  setKey: (key: K) => void;
  toggleDir: () => void;
  keys: Record<K, { label: string }>;
}

export interface PaginationApi {
  /** Loads the next page; also retries it when the previous request failed. */
  loadMore: () => void;
  reload: () => void;
  isFetchingMore: boolean;
  hasMore: boolean;
}

export interface SelectionApi {
  selectedIds: ReadonlySet<string>;
  count: number;
  isSelected: (id: string) => boolean;
  toggle: (id: string, e?: React.MouseEvent | React.KeyboardEvent) => void;
  selectRange: (fromId: string, toId: string) => void;
  selectAll: () => void;
  clear: () => void;
}

// ── Store snapshot (for useListView) ─────────────────────────────────────────

export interface ListViewSnapshot<T> {
  status: 'idle' | 'loading' | 'error';
  error?: unknown;
  visibleItems: T[];
  orderedIds: string[];
  /** Grouped sections in display order; `undefined` when the spec has no `sections`. */
  sections?: { key: string; items: T[] }[];
  reload: () => Promise<void>;
}

// ── Context value types ───────────────────────────────────────────────────────

export interface ItemContextValue<T> {
  item: T;
  id: string;
  index: number;
}

export interface SectionContextValue<T> {
  key: string;
  items: T[];
  count: number;
}

// ── Conditional return type helpers ───────────────────────────────────────────

/** Extracts the item type T from a spec via `getItemId`'s parameter. */
export type GetItemType<S> = S extends { getItemId: (item: infer T) => string } ? T : never;

/**
 * Extract the filter model type from a spec.
 * Uses `any` to avoid variance errors when S extends ListViewSpec<T>.
 */
export type FilterModelOf<S extends ListViewSpec<any>> =
  S['filter'] extends FilterSpec<any, infer F> ? F : FilterModel;

/**
 * Extract the sort key union from a spec.
 * Uses `any` to avoid variance errors when S extends ListViewSpec<T>.
 */
export type SortKeyOf<S extends ListViewSpec<any>> =
  S['sort'] extends SortSpec<any, infer K> ? K : string;

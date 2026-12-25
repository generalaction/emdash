import { Row, SectionHeader } from './list-row';
import { ListViewRoot, Toolbar, Body, Footer } from './list-view';
import { VirtualList } from './virtual-list';

// ── Public namespace ──────────────────────────────────────────────────────────

/**
 * ListView — the raw, virtualized list chrome. **Internal escape hatch, not a
 * page pattern**: page-level lists render through `CollectionView`
 * (`../collection-view/`), which owns this chrome and pairs it with the
 * headless `createListView` state factory below. Compose these pieces directly
 * only when a surface genuinely cannot fit `CollectionView`'s shell (for
 * example the workbench sidebar lists) — and expect to justify that in review.
 *
 * Usage (escape hatch only):
 * ```tsx
 * <ListView>
 *   <ListView.Toolbar>
 *     <SearchInput ... />
 *   </ListView.Toolbar>
 *   <ListView.Body>
 *     <ListView.List
 *       items={myItems}
 *       getItemKey={i => i.id}
 *       renderItem={item => (
 *         <ListView.Row interactive>...</ListView.Row>
 *       )}
 *     />
 *   </ListView.Body>
 * </ListView>
 * ```
 */
export const ListView = Object.assign(ListViewRoot, {
  Toolbar,
  Body,
  Footer,
  List: VirtualList,
  Row,
  SectionHeader,
});

// ── Re-export types ───────────────────────────────────────────────────────────

export type { ListViewSection, VirtualListProps, VirtualListHandle } from './virtual-list';
export type { RowProps, SectionHeaderProps } from './list-row';

// ── Pure primitives ───────────────────────────────────────────────────────────

export { matchesQuery, createTextMatcher } from './matching';
export type { TextMatcherOptions } from './matching';

export { compareStrings, compareNumbers, compareDates, byField } from './comparators';
export type { Comparator } from './comparators';

export { useQueryListSource } from './use-query-list-source';
export type { ExternalListSource, QueryResultLike } from './use-query-list-source';

// ── Headless state factory (createListView) ───────────────────────────────────

export { createListView } from './core/create-list-view';
export type { ListViewApi, ListProps, VirtualizationOptions } from './core/create-list-view';

export { ListViewStore } from './core/list-view-store';

export { defineFilter, defineSort, defineSelection } from './core/define-helpers';

export type {
  ListViewSpec,
  ListSource,
  SearchSpec,
  FilterSpec,
  FilterModel,
  SortSpec,
  SectionsSpec,
  PaginationSpec,
  SelectionSpec,
  ExternalSelectionStore,
  SearchApi,
  FilterApi,
  SortApi,
  PaginationApi,
  SelectionApi,
  ListViewSnapshot,
  ItemContextValue,
  SectionContextValue,
  FilterModelOf,
  SortKeyOf,
} from './core/types';

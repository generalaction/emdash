import type { ListViewSpec, FilterModel } from './types';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface PipelineInputs<F extends FilterModel, K extends string> {
  query: string;
  filterModel: F | undefined;
  sortKey: K | undefined;
  sortDir: 'asc' | 'desc';
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Groups items into sections, preserving the requested key order. */
export function groupItems<T>(
  items: T[],
  by: (item: T) => string,
  order?: string[]
): Array<{ key: string; items: T[] }> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = by(item);
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
    }
    bucket.push(item);
  }

  const allKeys = [...map.keys()];
  let orderedKeys: string[];
  if (order) {
    const orderSet = new Set(order);
    orderedKeys = [...order.filter((k) => map.has(k)), ...allKeys.filter((k) => !orderSet.has(k))];
  } else {
    orderedKeys = allKeys;
  }

  return orderedKeys.map((key) => ({ key, items: map.get(key)! }));
}

// ── Sync pipeline ─────────────────────────────────────────────────────────────

/**
 * Applies sync search → filter → sort stages to `rawItems`.
 * Never mutates `rawItems`; returns it unchanged when no stage applies.
 */
export function runSyncPipeline<T>(
  spec: ListViewSpec<T>,
  rawItems: T[],
  inputs: PipelineInputs<FilterModel, string>
): T[] {
  let items = rawItems;

  // Sync search
  if (spec.search?.kind === 'sync') {
    const { query } = inputs;
    if (query.trim()) {
      const { predicate } = spec.search;
      items = items.filter((item) => predicate(item, query));
    }
  }

  // Sync filter
  if (spec.filter?.kind === 'sync' && inputs.filterModel) {
    const { apply } = spec.filter;
    const model = inputs.filterModel;
    items = items.filter((item) => apply(item, model));
  }

  // Sync sort
  if (spec.sort && inputs.sortKey) {
    const cmp = spec.sort.keys[inputs.sortKey]?.compare;
    if (cmp) {
      items = [...items].sort(cmp);
      if (inputs.sortDir === 'desc') items = items.slice().reverse();
    }
  }

  return items;
}

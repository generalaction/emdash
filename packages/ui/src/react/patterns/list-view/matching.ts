// ── Primitives ────────────────────────────────────────────────────────────────

/**
 * Returns true when `haystack` contains `query` as a case-insensitive substring.
 * An empty query always matches.
 */
export function matchesQuery(haystack: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return haystack.toLowerCase().includes(q);
}

/**
 * Builds a reusable item-level predicate from a field accessor.
 *
 * ```ts
 * const matchAgent = createTextMatcher((a: Agent) => [a.name, a.description]);
 * const filtered = agents.filter((a) => matchAgent(a, query));
 * ```
 */
export function createTextMatcher<T>(
  getText: (item: T) => string | string[]
): (item: T, query: string) => boolean {
  return (item: T, query: string): boolean => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const raw = getText(item);
    const texts = Array.isArray(raw) ? raw : [raw];
    return texts.some((text) => text.toLowerCase().includes(q));
  };
}

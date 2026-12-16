import { glob } from 'node:fs/promises';
import path from 'node:path';
import { EMDASH_CONFIG_FILE } from '#primitives/emdash-config/api';

export type PreservedEntries = {
  /** Matched entries as checkout-relative POSIX paths, reduced to top-level entries. */
  entries: string[];
  /** Patterns refused because they could reach outside the checkout. */
  unsafePatterns: string[];
};

/**
 * Resolves a project's `preservePatterns` against one checkout with `fs.glob`: cost
 * scales with the matched set, never with the whole ignored tree. A match nested
 * inside another matched directory rides its parent. `.emdash.json` and `.git` are
 * never preserved entries; the registry owns both separately.
 */
export async function resolvePreservedEntries(
  checkoutPath: string,
  patterns: readonly string[]
): Promise<PreservedEntries> {
  const safePatterns: string[] = [];
  const unsafePatterns: string[] = [];
  for (const pattern of patterns) {
    (isSafePattern(pattern) ? safePatterns : unsafePatterns).push(pattern);
  }
  if (safePatterns.length === 0) return { entries: [], unsafePatterns };

  const matched = new Set<string>();
  for await (const match of glob(safePatterns, { cwd: checkoutPath })) {
    const relative = match.split(path.sep).join('/');
    if (relative === EMDASH_CONFIG_FILE || relative === '.git' || relative.startsWith('.git/')) {
      continue;
    }
    matched.add(relative);
  }

  const sorted = [...matched].sort();
  const entries: string[] = [];
  const kept = new Set<string>();
  for (const entry of sorted) {
    // A sibling like `dist-old` sorts between `dist` and `dist/out.js`, so
    // checking only the last kept entry would miss the parent. Walk every
    // ancestor instead; sorting guarantees a parent is seen before its children.
    let ancestor = entry;
    let nested = false;
    while (ancestor.includes('/')) {
      ancestor = ancestor.slice(0, ancestor.lastIndexOf('/'));
      if (kept.has(ancestor)) {
        nested = true;
        break;
      }
    }
    if (nested) continue;
    entries.push(entry);
    kept.add(entry);
  }
  return { entries, unsafePatterns };
}

function isSafePattern(pattern: string): boolean {
  if (!pattern || path.isAbsolute(pattern)) return false;
  return !pattern.split(/[\\/]/).some((part) => part === '..');
}

import { glob } from 'node:fs/promises';
import path from 'node:path';
import { EMDASH_CONFIG_FILE } from '#primitives/emdash-config/api';

export type PreservedEntries = {
  /** Matched entries as checkout-relative POSIX paths. */
  entries: string[];
  /** Patterns refused because they could reach outside the checkout. */
  unsafePatterns: string[];
};

/** Resolve the top-level matches when every matched entry is eligible. */
export async function resolvePreservedEntries(
  checkoutPath: string,
  patterns: readonly string[]
): Promise<PreservedEntries> {
  const { entries, unsafePatterns } = await matchPreservePatterns(checkoutPath, patterns);
  return { entries: topLevelEntries(entries), unsafePatterns };
}

/**
 * Resolves a project's `preservePatterns` against one checkout with `fs.glob`: cost
 * scales with the matched set, never with the whole ignored tree. Keep nested matches so callers can filter
 * eligible parents before reducing the selection. The registry owns `.emdash.json` and `.git`.
 */
export async function matchPreservePatterns(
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

  return { entries: [...matched], unsafePatterns };
}

export function topLevelEntries(matches: readonly string[]): string[] {
  const sorted = [...matches].sort();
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
  return entries;
}

function isSafePattern(pattern: string): boolean {
  if (!pattern || path.isAbsolute(pattern)) return false;
  return !pattern.split(/[\\/]/).some((part) => part === '..');
}

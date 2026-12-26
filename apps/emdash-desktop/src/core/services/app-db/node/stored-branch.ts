import type { GitBranchRef } from '@core/primitives/git/api';

/**
 * The persisted form of a Branch stored in SQLite. The column is plain text so
 * app code, not Drizzle, owns compatibility with historical storage formats.
 */
export type StoredBranch = string & { readonly __storedBranch: unique symbol };

export function toStoredBranch(branch: GitBranchRef | null | undefined): StoredBranch | null {
  return branch ? (JSON.stringify(branch) as StoredBranch) : null;
}

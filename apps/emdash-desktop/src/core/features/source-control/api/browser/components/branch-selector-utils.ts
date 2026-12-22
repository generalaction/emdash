import type { GitBranchRef } from '@core/primitives/git/api';

export type BranchLabelRemoteMode = 'full' | 'short';

export function getBranchLabel(
  branch: GitBranchRef,
  options: { remote?: BranchLabelRemoteMode } = {}
): string {
  if (branch.type !== 'remote') return branch.branch;
  return options.remote === 'short' ? branch.branch : `${branch.remote.name}/${branch.branch}`;
}

export function filterBranchesForPicker(
  branches: ReadonlyArray<GitBranchRef>,
  tab: 'local' | 'remote',
  remoteName?: string
): GitBranchRef[] {
  return branches.filter(
    (branch) =>
      branch.type === tab &&
      (branch.type !== 'remote' || !remoteName || branch.remote.name === remoteName)
  );
}

export function prioritizeExactBranchMatches(
  branches: ReadonlyArray<GitBranchRef>,
  query: string,
  branchLabelRemote: BranchLabelRemoteMode = 'full'
): GitBranchRef[] {
  return prioritizeExactBranchItems(
    branches,
    query,
    (branch) => branch,
    (branch) => getBranchLabel(branch, { remote: branchLabelRemote }),
    true
  );
}

export function prioritizeExactBranchItems<T>(
  items: ReadonlyArray<T>,
  query: string,
  getBranch: (item: T) => GitBranchRef,
  getLabel: (item: T) => string,
  alwaysCopy = false
): T[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery || items.length <= 1) {
    return alwaysCopy ? [...items] : (items as T[]);
  }

  let rank0: T[] | undefined;
  let rank1: T[] | undefined;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const rank = getExactMatchRank(getBranch(item), normalizedQuery, getLabel(item));
    if (rank === 0) {
      (rank0 ??= []).push(item);
    } else if (rank === 1) {
      (rank1 ??= []).push(item);
    }
  }
  if (!rank0 && !rank1) {
    return alwaysCopy ? [...items] : (items as T[]);
  }

  const ordered: T[] = [];
  if (rank0) ordered.push(...rank0);
  if (rank1) ordered.push(...rank1);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (getExactMatchRank(getBranch(item), normalizedQuery, getLabel(item)) === 2) {
      ordered.push(item);
    }
  }
  return ordered;
}

function getExactMatchRank(branch: GitBranchRef, normalizedQuery: string, label: string): number {
  if (branch.branch.toLocaleLowerCase() === normalizedQuery) return 0;
  if (label !== branch.branch && label.toLocaleLowerCase() === normalizedQuery) {
    return 1;
  }
  return 2;
}

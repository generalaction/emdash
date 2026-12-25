import type { GitBranchRef } from '@emdash/core/runtimes/git/api';

export function resolveInitialBaseBranch(
  branches: GitBranchRef[],
  defaultBranch: GitBranchRef | undefined,
  /** The effective base remote; null (no remotes) matches no remote branches. */
  projectRemoteName: string | null
): GitBranchRef | undefined {
  if (!defaultBranch) return undefined;
  if (defaultBranch.type === 'local') {
    return branches.find(
      (branch) => branch.type === 'local' && branch.branch === defaultBranch.branch
    );
  }
  return branches.find(
    (branch) =>
      branch.type === 'remote' &&
      branch.remote.name === projectRemoteName &&
      branch.branch === defaultBranch.branch
  );
}

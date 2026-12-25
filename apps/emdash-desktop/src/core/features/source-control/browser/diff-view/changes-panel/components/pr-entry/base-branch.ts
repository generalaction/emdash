import type { GitBranchRef } from '@emdash/core/runtimes/git/api';

export function resolveInitialBaseBranch(
  branches: GitBranchRef[],
  defaultBranch: GitBranchRef | undefined,
  /** The effective base remote; null (no remotes) matches no remote branches. */
  projectRemoteName: string | null
): GitBranchRef | undefined {
  const projectRemoteBranches = branches.filter(
    (branch) => branch.type === 'remote' && branch.remote.name === projectRemoteName
  );
  if (!defaultBranch) return undefined;
  return projectRemoteBranches.find((branch) => branch.branch === defaultBranch.branch);
}

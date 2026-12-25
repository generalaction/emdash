import type { GitBranchRef } from '@emdash/core/runtimes/git/api';

export function resolveInitialBaseBranch(
  branches: GitBranchRef[],
  preferredBase: GitBranchRef | undefined,
  defaultBranch: GitBranchRef | undefined,
  /** The effective base remote; null (no remotes) matches no remote branches. */
  projectRemoteName: string | null
): GitBranchRef | undefined {
  const projectRemoteBranches = branches.filter(
    (branch) => branch.type === 'remote' && branch.remote.name === projectRemoteName
  );
  const preferredName = preferredBase?.branch;
  if (preferredName) {
    if (preferredBase?.type === 'remote' && preferredBase.remote.name === projectRemoteName) {
      const preferredRemote = projectRemoteBranches.find(
        (branch) => branch.branch === preferredName
      );
      if (preferredRemote) return preferredRemote;
    }

    const preferredLocal = branches.find(
      (branch) => branch.type === 'local' && branch.branch === preferredName
    );
    if (preferredLocal) return preferredLocal;

    const preferredRemote = projectRemoteBranches.find((branch) => branch.branch === preferredName);
    if (preferredRemote) return preferredRemote;
  }

  if (!defaultBranch) return undefined;
  if (defaultBranch.type === 'remote') {
    return projectRemoteBranches.find((branch) => branch.branch === defaultBranch.branch);
  }

  return (
    branches.find((branch) => branch.type === 'local' && branch.branch === defaultBranch.branch) ??
    projectRemoteBranches.find((branch) => branch.branch === defaultBranch.branch)
  );
}

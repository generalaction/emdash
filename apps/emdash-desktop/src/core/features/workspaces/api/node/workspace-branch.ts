import type { GitSetup } from '@core/primitives/tasks/api';
import type { WorkspaceConfig, WorkspaceKind } from '@core/primitives/workspaces/api';

type WorkspaceBranchRow = {
  kind?: WorkspaceKind | null;
  config?: WorkspaceConfig | null;
};

function deriveBranchName(git: GitSetup): string | null {
  switch (git.kind) {
    case 'none':
      return null;
    case 'use-branch':
    case 'create-branch':
      return git.branchName;
    case 'pr-branch':
      return git.taskBranch ?? git.headBranch;
  }
}

/** Branch identity lives in `workspaces.config` — only worktrees carry one. */
export function getProvisionedWorkspaceBranch(workspace: WorkspaceBranchRow): string | null {
  if (workspace.kind === 'repository' || workspace.kind === 'directory') return null;
  if (workspace.config) return deriveBranchName(workspace.config.git);
  return null;
}

/** The branch that may go with the worktree: only one the task created from a source branch. */
export function getDeletableWorkspaceBranch(workspace: WorkspaceBranchRow): string | null {
  const git = workspace.config?.git;
  if (git?.kind !== 'create-branch' || git.branchName === git.fromBranch.branch) return null;
  return getProvisionedWorkspaceBranch(workspace);
}

/**
 * The branch options of a worktree delete. One choice covers every task of a bulk delete, so a
 * branch the task only uses is left out here. The name is for hosts that do not know it.
 */
export function branchDeletion(
  workspace: WorkspaceBranchRow,
  deleteBranch: boolean
): { deleteBranch: boolean; branch?: string } {
  if (!deleteBranch || !workspace.config) return { deleteBranch };
  const branch = getDeletableWorkspaceBranch(workspace);
  return branch === null ? { deleteBranch: false } : { deleteBranch, branch };
}

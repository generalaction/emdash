import type { ProjectWorkspaceGitStats } from '@core/primitives/workspaces/api';

/**
 * The delete confirmation for a worktree row. It states what happens to uncommitted work the
 * same way for every worktree: the changes Git reports, or, when Git cannot read the worktree
 * (for example a directory a failed removal left behind), that it may hold some.
 */
export function workspaceDeleteDescription(item: {
  gitStats?: ProjectWorkspaceGitStats;
  row: { hasActiveSessions: boolean };
}): string {
  const base = item.row.hasActiveSessions
    ? 'This removes the workspace and its linked tasks. Active sessions will be stopped.'
    : 'This removes the workspace. Linked tasks are deleted with their owned worktrees.';
  const stats = item.gitStats;
  if (!stats) {
    return (
      `${base} Its Git status cannot be read, so it may hold uncommitted changes; ` +
      'they are deleted with it.'
    );
  }
  if (stats.added > 0 || stats.removed > 0) {
    return `${base} Its uncommitted changes (+${stats.added} -${stats.removed}) are deleted with it.`;
  }
  return base;
}

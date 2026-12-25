export type WorkspaceType = 'local' | 'project-ssh';

/**
 * Describes the physical nature of a workspace directory.
 * Stored in `workspaces.kind`; the retirement migration train rewrote all
 * legacy vocabulary (`project-root`, `path`, null) into these values.
 */
export type WorkspaceKind = 'worktree' | 'repository' | 'directory';

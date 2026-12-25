import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';

/** A present, registered host record: a worktree when it has a parent, else a repository. */
export function workspaceRecord(
  id: string,
  path: string,
  parentId: string | null = null
): WorkspaceRecord {
  return {
    id,
    kind: parentId === null ? 'repository' : 'worktree',
    path,
    parentId,
    origin: 'registered',
    gitAdminName: null,
    observedStatus: 'present',
    creation: null,
    lastCreateOutcome: null,
    lifecycle: null,
    lastRemovalAttempt: null,
    git: null,
    lastActivatedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastObservedAt: 1,
    config: null,
    runtime: null,
  };
}

/**
 * Review of PR #3607 (issue #3595): deleting a project must never remove, untrack or
 * delete anything that another live project, or a live task or automation of another live
 * project, still references. Workspace rows can be shared:
 * - the registry backfill (`consolidateWorkspaceBackfill`) retires a duplicate project by
 *   tombstoning it and rebinds it onto the survivor's repository workspace;
 * - after an interrupted delete the user re-adds the same folder, so the new live project
 *   gets the tombstoned project's repository workspace, and may reuse its worktree.
 * The two scenarios use the real backfill and real registry; the property over arbitrary
 * sharing is in `project-delete-ownership.db.test.ts`.
 */
import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import type { Logger } from '@emdash/shared/logger';
import { openFixture } from '@tooling/utils/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deleteProject,
  type ProjectDeletionDependencies,
} from '@core/features/projects/node/operations/deleteProject';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import { workspacePathIdentityKey } from '@core/features/workspaces/api/workspace-path-identity';
import { consolidateWorkspaceBackfill } from '@core/features/workspaces/node/sync/consolidate-workspace-backfill';
import type { WorkspaceRow } from '@core/services/app-db/node/schema';
import type { MementosRuntimeClient } from '@core/services/runtime-broker/api/clients';

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const provenanceConfig = JSON.stringify({
  version: '2',
  git: {
    kind: 'create-branch',
    branchName: 'feature/example',
    fromBranch: { type: 'local', branch: 'main' },
    pushBranch: false,
  },
  workspace: { kind: 'new-worktree' },
});

/** Worktree directories on the (fake) host disk, by path identity. */
function makeDisk(fixture: Fixture) {
  const paths = new Set(
    (fixture.sqlite.prepare(`SELECT path FROM workspaces`).all() as { path: string }[]).map((row) =>
      workspacePathIdentityKey(row.path)
    )
  );
  return paths;
}

function makeDependencies(fixture: Fixture, disk: Set<string>) {
  const ok = { success: true as const, data: undefined };
  const deleteWorktree = vi.fn(async ({ workspaceId }: { workspaceId: string }) => {
    const row = fixture.sqlite
      .prepare(`SELECT path FROM workspaces WHERE id = ?`)
      .get(workspaceId) as { path: string } | undefined;
    if (row) disk.delete(workspacePathIdentityKey(row.path));
    return ok;
  });
  const client = {
    workspaceRegistry: { deleteWorktree, deleteWorkspace: async () => ok },
  };
  const dependencies: ProjectDeletionDependencies = {
    db: fixture.db,
    runtimes: { client: async () => ({ success: true as const, data: client }) } as never,
    automations: { removeProjectDeployments: async () => {} },
    getMementosRuntimeClient: async () =>
      ({
        deleteBySubject: async () => ok,
        deleteOrphans: async () => ok,
      }) as unknown as MementosRuntimeClient,
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger,
    hosts: { lease: () => {}, requireReady: () => ({ success: false }) as never },
    projects: { invalidate: async () => {} },
    pullRequests: { deleteProjectData: async () => {} },
    sessionCleanup: {
      resolve: async () => ({
        acpConversationIds: [],
        tuiConversationIds: [],
        terminalSessionIds: [],
        tmuxSessionIdentities: [],
      }),
      killAcp: async () => {},
      killTerminals: async () => {},
    },
    telemetry: { capture: vi.fn() },
  };
  return { dependencies, deleteWorktree };
}

function record(id: string, path: string): WorkspaceRecord {
  return {
    id,
    kind: 'repository',
    path,
    parentId: null,
    origin: 'registered',
    gitAdminName: null,
    observedStatus: 'present',
    creation: null,
    lastCreateOutcome: null,
    lifecycle: null,
    lastRemovalAttempt: null,
    git: null,
    lastActivatedAt: null,
    createdAt: 0,
    updatedAt: 0,
    lastObservedAt: 0,
    config: null,
    runtime: null,
  };
}

describe('deleteProject never touches what another live project references', () => {
  const fixtures: Fixture[] = [];
  afterEach(() => {
    for (const fixture of fixtures.splice(0)) fixture.close();
  });
  async function fresh(): Promise<Fixture> {
    const fixture = await openFixture('empty');
    fixtures.push(fixture);
    return fixture;
  }

  it('a duplicate retired by the registry backfill is deleted without untracking the survivor workspace', async () => {
    const fixture = await fresh();
    fixture.sqlite.exec(`
      INSERT INTO workspaces (id, type, kind, location, path, created_at) VALUES
        ('ws-a', 'local', 'repository', 'local', '/repo', '2026-01-01'),
        ('ws-b', 'local', 'repository', 'local', '/repo/', '2026-01-02');
      INSERT INTO workspaces (id, type, kind, location, path, parent_id, config) VALUES
        ('ws-w', 'local', 'worktree', 'local', '/wt/s', 'ws-a', '${provenanceConfig}');
      INSERT INTO projects (id, name, repository_workspace_id, created_at) VALUES
        ('survivor', 'Repo', 'ws-a', '2026-01-01'), ('dup', 'Repo copy', 'ws-b', '2026-01-02');
      INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES
        ('task-s', 'survivor', 'kept', 'in_progress', 'ws-w');
    `);
    const registry = createWorkspaceRegistry(fixture.db);
    const host = { location: 'local' as const, sshConnectionId: null };
    consolidateWorkspaceBackfill(
      fixture.db,
      host,
      [
        { source: registry.getLive('ws-a') as WorkspaceRow, record: record('ws-a', '/repo') },
        { source: registry.getLive('ws-b') as WorkspaceRow, record: record('ws-a', '/repo') },
      ],
      []
    );
    // The state the backfill leaves: the duplicate is tombstoned onto the survivor's root.
    expect(
      fixture.sqlite
        .prepare(
          `SELECT id, repository_workspace_id, deleted_at IS NOT NULL AS gone FROM projects ORDER BY id`
        )
        .all()
    ).toEqual([
      { id: 'dup', repository_workspace_id: 'ws-a', gone: 1 },
      { id: 'survivor', repository_workspace_id: 'ws-a', gone: 0 },
    ]);
    const disk = makeDisk(fixture);
    const { dependencies, deleteWorktree } = makeDependencies(fixture, disk);

    const result = await deleteProject(dependencies, 'dup');

    expect(result.success).toBe(true);
    expect(registry.getLive('ws-a')?.id).toBe('ws-a');
    expect(registry.getLive('ws-w')?.id).toBe('ws-w');
    expect(deleteWorktree).not.toHaveBeenCalled();
    expect(disk.has(workspacePathIdentityKey('/wt/s'))).toBe(true);
    expect(fixture.sqlite.prepare(`SELECT id FROM projects`).all()).toEqual([{ id: 'survivor' }]);
    expect(fixture.sqlite.prepare(`SELECT id FROM tasks`).all()).toEqual([{ id: 'task-s' }]);
  });

  it('a project re-added on the folder of a half-deleted one keeps its root and reused worktree', async () => {
    const fixture = await fresh();
    fixture.sqlite.exec(`
      INSERT INTO workspaces (id, type, kind, location, path) VALUES
        ('repo-root', 'local', 'repository', 'local', '/repo');
      INSERT INTO workspaces (id, type, kind, location, path, parent_id, config) VALUES
        ('ws-1', 'local', 'worktree', 'local', '/wt/1', 'repo-root', '${provenanceConfig}');
      INSERT INTO projects (id, name, repository_workspace_id, deleted_at) VALUES
        ('project-a', 'Repo', 'repo-root', '2026-12-03T00:00:00.000Z');
      INSERT INTO projects (id, name, repository_workspace_id) VALUES
        ('project-b', 'Repo', 'repo-root');
      INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES
        ('task-a1', 'project-a', 'left over', 'in_progress', 'ws-1'),
        ('task-b1', 'project-b', 'reuses it', 'in_progress', 'ws-1');
    `);
    const disk = makeDisk(fixture);
    const { dependencies, deleteWorktree } = makeDependencies(fixture, disk);
    const registry = createWorkspaceRegistry(fixture.db);

    const result = await deleteProject(dependencies, 'project-a');

    expect(result.success).toBe(true);
    expect(registry.getLive('repo-root')?.id).toBe('repo-root');
    expect(registry.getLive('ws-1')?.deletionTombstone ?? null).toBeNull();
    expect(deleteWorktree).not.toHaveBeenCalled();
    expect(disk.has(workspacePathIdentityKey('/wt/1'))).toBe(true);
    expect(fixture.sqlite.prepare(`SELECT id FROM tasks`).all()).toEqual([{ id: 'task-b1' }]);
  });
});

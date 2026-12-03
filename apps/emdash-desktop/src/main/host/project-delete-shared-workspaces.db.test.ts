/**
 * Review of PR #3607 (issue #3595): deleting a project must never remove, untrack or
 * delete anything that another live project, or a live task or automation of another live
 * project, still references. Workspace rows can be shared:
 * - the registry backfill (`consolidateWorkspaceBackfill`) retires a duplicate project by
 *   tombstoning it and rebinds it onto the survivor's repository workspace;
 * - after an interrupted delete the user re-adds the same folder, so the new live project
 *   gets the tombstoned project's repository workspace, and may reuse its worktree.
 * The two scenarios use the real backfill and real registry; the property covers arbitrary
 * sharing between generated projects, tasks, automations and workspaces.
 */
import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import type { Logger } from '@emdash/shared/logger';
import { openFixture } from '@tooling/utils/db';
import fc from 'fast-check';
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

  it('property: deleting one project changes nothing another live project or its live tasks reference', async () => {
    const workspaceArb = fc.record({
      kind: fc.constantFrom('repository', 'worktree', 'worktree-adopted'),
      // Paths collide in identity (trailing slash) so path sharing between rows is generated.
      dir: fc.integer({ min: 0, max: 4 }),
      slash: fc.boolean(),
      remote: fc.boolean(),
    });
    const scenarioArb = fc.record({
      workspaces: fc.array(workspaceArb, { minLength: 1, maxLength: 7 }),
      projects: fc.array(
        fc.record({ repo: fc.nat(), deleted: fc.boolean(), noRepo: fc.boolean() }),
        { minLength: 2, maxLength: 4 }
      ),
      tasks: fc.array(
        fc.record({ project: fc.nat(), workspace: fc.option(fc.nat()), deleted: fc.boolean() }),
        { maxLength: 8 }
      ),
      automations: fc.array(
        fc.record({ project: fc.option(fc.nat()), workspace: fc.option(fc.nat()) }),
        { maxLength: 3 }
      ),
      target: fc.nat(),
    });

    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        const fixture = await fresh();
        const sqlite = fixture.sqlite;
        sqlite
          .prepare(
            `INSERT INTO ssh_connections (id, name, host, port, username, auth_type) VALUES ('ssh-1', 's', 'h', 22, 'u', 'agent')`
          )
          .run();
        const wsIds: string[] = [];
        const usedPaths = new Set<string>();
        scenario.workspaces.forEach((w, index) => {
          const id = `ws-${index}`;
          const path = `/d${w.dir}${w.slash ? '/' : ''}`;
          const location = w.remote ? 'remote' : 'local';
          const exact = `${location}:${path}`;
          if (usedPaths.has(exact)) return; // the live-path unique index forbids it
          usedPaths.add(exact);
          sqlite
            .prepare(
              `INSERT INTO workspaces (id, type, kind, location, ssh_connection_id, path, config) VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              id,
              w.remote ? 'ssh' : 'local',
              w.kind === 'repository' ? 'repository' : 'worktree',
              location,
              w.remote ? 'ssh-1' : null,
              path,
              w.kind === 'worktree' ? provenanceConfig : null
            );
          wsIds.push(id);
        });
        const liveRepos = new Set<string>();
        const projectIds = scenario.projects.map((p, index) => {
          const id = `p-${index}`;
          const repo = p.noRepo ? null : wsIds[p.repo % wsIds.length]!;
          // The live-project unique index on repository_workspace_id: a live clash is tombstoned.
          const deleted = p.deleted || (repo !== null && liveRepos.has(repo));
          if (!deleted && repo) liveRepos.add(repo);
          sqlite
            .prepare(
              `INSERT INTO projects (id, name, repository_workspace_id, deleted_at) VALUES (?, ?, ?, ?)`
            )
            .run(id, id, repo, deleted ? '2026-12-03T00:00:00.000Z' : null);
          sqlite.prepare(`INSERT INTO project_settings (project_id) VALUES (?)`).run(id);
          return id;
        });
        scenario.tasks.forEach((t, index) => {
          const projectId = projectIds[t.project % projectIds.length]!;
          const workspaceId = t.workspace === null ? null : wsIds[t.workspace % wsIds.length]!;
          sqlite
            .prepare(
              `INSERT INTO tasks (id, project_id, name, status, workspace_id, deleted_at) VALUES (?, ?, ?, 'in_progress', ?, ?)`
            )
            .run(
              `t-${index}`,
              projectId,
              `t-${index}`,
              workspaceId,
              t.deleted ? '2026-12-03' : null
            );
          sqlite
            .prepare(
              `INSERT INTO conversations (id, title, project_id, task_id) VALUES (?, 'c', ?, ?)`
            )
            .run(`c-${index}`, projectId, `t-${index}`);
        });
        const target = projectIds[scenario.target % projectIds.length]!;
        scenario.automations.forEach((a, index) => {
          const projectId = a.project === null ? null : projectIds[a.project % projectIds.length]!;
          const workspaceId = a.workspace === null ? null : wsIds[a.workspace % wsIds.length]!;
          // The target's own automations are parsed by the delete; give them no task config.
          const taskConfig =
            workspaceId === null || projectId === target
              ? null
              : JSON.stringify({
                  version: '1',
                  workspaceConfig: {
                    version: '2',
                    workspace: { kind: 'repository-instance', workspaceId },
                  },
                });
          sqlite
            .prepare(
              `INSERT INTO automations (id, name, project_id, task_config, enabled, revision, created_at, updated_at) VALUES (?, 'a', ?, ?, 1, 1, 0, 0)`
            )
            .run(`a-${index}`, projectId, taskConfig);
        });

        // Everything another live project references, and the paths of those workspaces.
        const otherLive = sqlite
          .prepare(`SELECT * FROM projects WHERE deleted_at IS NULL AND id != ?`)
          .all(target) as { id: string; repository_workspace_id: string | null }[];
        const otherIds = otherLive.map((p) => p.id);
        const inList = otherIds.map(() => '?').join(',') || 'NULL';
        const otherTasks = sqlite
          .prepare(`SELECT * FROM tasks WHERE deleted_at IS NULL AND project_id IN (${inList})`)
          .all(...otherIds) as { workspace_id: string | null }[];
        const otherAutomations = sqlite
          .prepare(`SELECT * FROM automations WHERE project_id IS NULL OR project_id != ?`)
          .all(target) as { project_id: string | null; task_config: string | null }[];
        const otherAutomationIds = (otherAutomations as unknown as { id: string }[]).map(
          (a) => a.id
        );
        const referenced = new Set<string>();
        for (const p of otherLive)
          if (p.repository_workspace_id) referenced.add(p.repository_workspace_id);
        for (const t of otherTasks) if (t.workspace_id) referenced.add(t.workspace_id);
        for (const a of otherAutomations.filter((row) => otherIds.includes(row.project_id ?? '')))
          for (const id of wsIds) if (a.task_config?.includes(`"${id}"`)) referenced.add(id);
        const keyOf = (row: { location: string; ssh_connection_id: string | null; path: string }) =>
          `${row.location}:${row.ssh_connection_id ?? ''}:${workspacePathIdentityKey(row.path)}`;
        const allWorkspaces = sqlite.prepare(`SELECT * FROM workspaces`).all() as {
          id: string;
          location: string;
          ssh_connection_id: string | null;
          path: string;
        }[];
        const referencedKeys = new Set(
          allWorkspaces.filter((w) => referenced.has(w.id)).map((w) => keyOf(w))
        );
        const protectedWorkspaces = allWorkspaces
          .filter((w) => referencedKeys.has(keyOf(w)))
          .map((w) => w.id);
        const snapshot = () => ({
          projects: sqlite
            .prepare(`SELECT * FROM projects WHERE id IN (${inList})`)
            .all(...otherIds),
          settings: sqlite
            .prepare(`SELECT * FROM project_settings WHERE project_id IN (${inList})`)
            .all(...otherIds),
          tasks: sqlite
            .prepare(`SELECT * FROM tasks WHERE project_id IN (${inList})`)
            .all(...otherIds),
          conversations: sqlite
            .prepare(`SELECT * FROM conversations WHERE project_id IN (${inList})`)
            .all(...otherIds),
          automations: otherAutomationIds.map((id) =>
            sqlite.prepare(`SELECT * FROM automations WHERE id = ?`).get(id)
          ),
          workspaces: protectedWorkspaces.map((id) =>
            sqlite.prepare(`SELECT * FROM workspaces WHERE id = ?`).get(id)
          ),
        });
        const disk = new Set(allWorkspaces.map((w) => keyOf(w)));
        const remove = (id: string) => {
          const row = allWorkspaces.find((w) => w.id === id);
          if (row) disk.delete(keyOf(row));
        };
        const { dependencies, deleteWorktree } = makeDependencies(fixture, new Set());
        deleteWorktree.mockImplementation(async ({ workspaceId }) => {
          remove(workspaceId);
          return { success: true as const, data: undefined };
        });

        const before = snapshot();
        const result = await deleteProject(dependencies, target);
        const after = snapshot();

        expect(result.success).toBe(true);
        expect(after).toEqual(before);
        for (const key of referencedKeys) expect(disk.has(key)).toBe(true);
        expect(sqlite.prepare(`SELECT * FROM projects WHERE id = ?`).all(target)).toEqual([]);
        fixture.close();
        fixtures.splice(fixtures.indexOf(fixture), 1);
      }),
      { numRuns: 300 }
    );
  }, 120_000);
});

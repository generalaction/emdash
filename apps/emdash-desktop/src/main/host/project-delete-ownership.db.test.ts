/**
 * PR #3607 review round 2: the ownership guard in `deleteProject`.
 *
 * Law, stated without the code's own helpers: deleting a project never untracks,
 * tombstones or deletes a workspace that a live project, a live task of a live project or
 * a live automation of a live project refers to, nor any other row for the same real
 * directory: the same host (every local row is the one local host, whatever SSH id it
 * carries) and the same path up to trailing slashes. Directories of such workspaces stay
 * on disk. "Refers to" is decided when the delete removes the row: a project added
 * while the delete runs (the old one is already hidden) is protected too.
 */
import type { Logger } from '@emdash/shared/logger';
import { openFixture } from '@tooling/utils/db';
import fc from 'fast-check';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  deleteProject,
  type ProjectDeletionDependencies,
} from '@core/features/projects/node/operations/deleteProject';
import type { MementosRuntimeClient } from '@core/services/runtime-broker/api/clients';

type Fixture = Awaited<ReturnType<typeof openFixture>>;
type Sqlite = Fixture['sqlite'];

const NUM_RUNS = Number(process.env.FC_NUM_RUNS ?? 100);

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

/** A valid stored automation task config naming `workspaceId`, compact or pretty-printed. */
function automationTaskConfig(workspaceId: string, spaced: boolean): string {
  const value = {
    version: '1',
    taskConfig: { version: '1', name: 'Nightly' },
    workspaceConfig: {
      version: '2',
      git: { kind: 'none' },
      workspace: { kind: 'repository-instance', workspaceId },
    },
  };
  return spaced ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}

/** The test's own notion of "the same directory": host + path without trailing slashes. */
function realPath(row: { location: string; ssh_connection_id: string | null; path: string }) {
  const host = row.location === 'local' ? 'local' : `remote:${row.ssh_connection_id}`;
  return `${host}|${row.path.replace(/\/+$/, '') || '/'}`;
}

type Row = { id: string; location: string; ssh_connection_id: string | null; path: string };

function allWorkspaces(sqlite: Sqlite): Row[] {
  return sqlite
    .prepare(`SELECT id, location, ssh_connection_id, path FROM workspaces`)
    .all() as Row[];
}

/** Real paths referenced by live projects other than `target`, their live tasks and automations. */
function protectedPaths(sqlite: Sqlite, target: string, automationRefs: Map<string, string>) {
  const ids = new Set<string>();
  const live = sqlite
    .prepare(
      `SELECT id, repository_workspace_id FROM projects WHERE deleted_at IS NULL AND id != ?`
    )
    .all(target) as { id: string; repository_workspace_id: string | null }[];
  for (const project of live) {
    if (project.repository_workspace_id) ids.add(project.repository_workspace_id);
    const taskRows = sqlite
      .prepare(`SELECT workspace_id FROM tasks WHERE project_id = ? AND deleted_at IS NULL`)
      .all(project.id) as { workspace_id: string | null }[];
    for (const task of taskRows) if (task.workspace_id) ids.add(task.workspace_id);
    const automationRows = sqlite
      .prepare(`SELECT id FROM automations WHERE project_id = ? AND deleted_at IS NULL`)
      .all(project.id) as { id: string }[];
    for (const automation of automationRows) {
      const ref = automationRefs.get(automation.id);
      if (ref) ids.add(ref);
    }
  }
  return new Set(
    allWorkspaces(sqlite)
      .filter((row) => ids.has(row.id))
      .map(realPath)
  );
}

function makeDependencies(sqlite: Sqlite, db: Fixture['db'], disk: Set<string>, hook: () => void) {
  const ok = { success: true as const, data: undefined };
  const client = {
    workspaceRegistry: {
      // No hook here: once the host is removing a directory, a re-add that reuses that same
      // directory is the window this PR leaves open (see the report).
      deleteWorktree: vi.fn(async ({ workspaceId }: { workspaceId: string }) => {
        const row = allWorkspaces(sqlite).find((w) => w.id === workspaceId);
        if (row) disk.delete(realPath(row));
        return ok;
      }),
      deleteWorkspace: async () => ok,
    },
  };
  const dependencies: ProjectDeletionDependencies = {
    db,
    runtimes: {
      client: async () => {
        hook();
        return { success: true as const, data: client };
      },
    } as never,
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
        acpConversationIds: ['c'],
        tuiConversationIds: [],
        terminalSessionIds: [],
        tmuxSessionIdentities: [],
      }),
      killAcp: async () => hook(),
      killTerminals: async () => {},
    },
    telemetry: { capture: vi.fn() },
  };
  return { dependencies, deleteWorktree: client.workspaceRegistry.deleteWorktree };
}

function liveState(sqlite: Sqlite, id: string) {
  return sqlite
    .prepare(
      `SELECT untracked_at IS NULL AND deletion_tombstone IS NULL AS live FROM workspaces WHERE id = ?`
    )
    .get(id) as { live: number } | undefined;
}

describe('deleteProject ownership guard (#3607 round 2)', () => {
  let fixture: Fixture;
  beforeAll(async () => {
    fixture = await openFixture('empty');
    fixture.sqlite
      .prepare(
        `INSERT INTO ssh_connections (id, name, host, port, username, auth_type) VALUES ('ssh-1', 's', 'h', 22, 'u', 'agent')`
      )
      .run();
  });
  afterAll(() => fixture.close());
  afterEach(() => reset(fixture.sqlite));

  function reset(sqlite: Sqlite) {
    sqlite.exec(`
      DELETE FROM automations; DELETE FROM conversations; DELETE FROM tasks;
      DELETE FROM project_settings; DELETE FROM projects; DELETE FROM workspaces;
      DELETE FROM search_index;
    `);
  }

  function seedWorkspace(
    id: string,
    kind: 'repository' | 'worktree',
    path: string,
    opts: { remote?: boolean; staleSsh?: boolean; provenance?: boolean } = {}
  ) {
    const location = opts.remote ? 'remote' : 'local';
    fixture.sqlite
      .prepare(
        `INSERT INTO workspaces (id, type, kind, location, ssh_connection_id, path, config) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        opts.remote ? 'project-ssh' : 'local',
        kind,
        location,
        opts.remote || opts.staleSsh ? 'ssh-1' : null,
        path,
        opts.provenance ? provenanceConfig : null
      );
  }

  it('1: a local row with a stale SSH id is the same directory as the live project’s row', async () => {
    seedWorkspace('root-a', 'repository', '/repo', { staleSsh: true });
    seedWorkspace('root-b', 'repository', '/repo/');
    seedWorkspace('wt-a', 'worktree', '/wt/1', { staleSsh: true, provenance: true });
    seedWorkspace('wt-b', 'worktree', '/wt/1/');
    fixture.sqlite.exec(`
      INSERT INTO projects (id, name, repository_workspace_id) VALUES ('a', 'A', 'root-a'), ('b', 'B', 'root-b');
      INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES
        ('ta', 'a', 'ta', 'in_progress', 'wt-a'), ('tb', 'b', 'tb', 'in_progress', 'wt-b');
    `);
    const disk = new Set(allWorkspaces(fixture.sqlite).map(realPath));
    const { dependencies, deleteWorktree } = makeDependencies(
      fixture.sqlite,
      fixture.db,
      disk,
      () => {}
    );

    expect((await deleteProject(dependencies, 'a')).success).toBe(true);

    expect(deleteWorktree).not.toHaveBeenCalled();
    expect(disk.has('local|/wt/1')).toBe(true);
    expect([liveState(fixture.sqlite, 'root-a'), liveState(fixture.sqlite, 'wt-a')]).toEqual([
      { live: 1 },
      { live: 1 },
    ]);
  });

  it('2: a project added while the delete runs keeps the root and the worktree it reuses', async () => {
    seedWorkspace('root', 'repository', '/repo');
    seedWorkspace('wt-1', 'worktree', '/wt/1', { provenance: true });
    seedWorkspace('wt-2', 'worktree', '/wt/2', { provenance: true });
    fixture.sqlite.exec(`
      INSERT INTO projects (id, name, repository_workspace_id) VALUES ('a', 'A', 'root');
      INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES
        ('t1', 'a', 't1', 'in_progress', 'wt-1'), ('t2', 'a', 't2', 'in_progress', 'wt-2');
    `);
    const disk = new Set(allWorkspaces(fixture.sqlite).map(realPath));
    // The user re-adds the folder after the delete has read ownership and before it removes
    // anything (A is hidden by then): the new project claims the root and reuses wt-1.
    let added = false;
    const readd = () => {
      if (added) return;
      added = true;
      fixture.sqlite.exec(`
        INSERT INTO projects (id, name, repository_workspace_id) VALUES ('b', 'B', 'root');
        INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES ('tb', 'b', 'tb', 'in_progress', 'wt-1');
      `);
    };
    const { dependencies } = makeDependencies(fixture.sqlite, fixture.db, disk, readd);

    expect((await deleteProject(dependencies, 'a')).success).toBe(true);

    expect(added).toBe(true);
    expect([liveState(fixture.sqlite, 'root'), liveState(fixture.sqlite, 'wt-1')]).toEqual([
      { live: 1 },
      { live: 1 },
    ]);
    expect(disk.has('local|/wt/1')).toBe(true);
    expect(disk.has('local|/wt/2')).toBe(false);
    expect(fixture.sqlite.prepare(`SELECT id FROM projects`).all()).toEqual([{ id: 'b' }]);
  });

  it('3: a live automation naming the worktree in pretty-printed JSON protects it', async () => {
    seedWorkspace('root-a', 'repository', '/a');
    seedWorkspace('root-b', 'repository', '/b');
    seedWorkspace('wt-1', 'worktree', '/wt/1', { provenance: true });
    fixture.sqlite.exec(`
      INSERT INTO projects (id, name, repository_workspace_id) VALUES ('a', 'A', 'root-a'), ('b', 'B', 'root-b');
      INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES ('t1', 'a', 't1', 'in_progress', 'wt-1');
    `);
    fixture.sqlite
      .prepare(
        `INSERT INTO automations (id, name, project_id, task_config, enabled, revision, created_at, updated_at)
         VALUES ('auto-b', 'Nightly', 'b', ?, 1, 1, 0, 0)`
      )
      .run(automationTaskConfig('wt-1', true));
    const disk = new Set(allWorkspaces(fixture.sqlite).map(realPath));
    const { dependencies, deleteWorktree } = makeDependencies(
      fixture.sqlite,
      fixture.db,
      disk,
      () => {}
    );

    expect((await deleteProject(dependencies, 'a')).success).toBe(true);

    expect(deleteWorktree).not.toHaveBeenCalled();
    expect(liveState(fixture.sqlite, 'wt-1')).toEqual({ live: 1 });
  });

  it('property: nothing a live project refers to is untracked or deleted', async () => {
    const workspaceArb = fc.record({
      kind: fc.constantFrom('repository', 'worktree', 'adopted'),
      dir: fc.integer({ min: 0, max: 1 }),
      slash: fc.boolean(),
      remote: fc.boolean(),
      staleSsh: fc.boolean(),
    });
    const scenarioArb = fc.record({
      workspaces: fc.array(workspaceArb, { minLength: 1, maxLength: 7 }),
      projects: fc.array(fc.record({ repo: fc.option(fc.nat()), deleted: fc.boolean() }), {
        minLength: 1,
        maxLength: 4,
      }),
      tasks: fc.array(
        fc.record({ project: fc.nat(), workspace: fc.option(fc.nat()), deleted: fc.boolean() }),
        { maxLength: 8 }
      ),
      automations: fc.array(
        fc.record({ project: fc.option(fc.nat()), workspace: fc.nat(), spaced: fc.boolean() }),
        { maxLength: 3 }
      ),
      readd: fc.option(
        fc.record({ repo: fc.nat(), task: fc.option(fc.nat()), at: fc.integer({ min: 1, max: 6 }) })
      ),
      target: fc.nat(),
    });

    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        const sqlite = fixture.sqlite;
        reset(sqlite);
        const wsIds: string[] = [];
        const exact = new Set<string>();
        scenario.workspaces.forEach((w, index) => {
          const path = `/d${w.dir}${w.slash ? '/' : ''}`;
          const key = `${w.remote ? 'remote' : 'local'}:${path}`;
          if (exact.has(key)) return; // the live-path unique indexes forbid an exact duplicate
          exact.add(key);
          seedWorkspace(`ws-${index}`, w.kind === 'repository' ? 'repository' : 'worktree', path, {
            remote: w.remote,
            staleSsh: !w.remote && w.staleSsh,
            provenance: w.kind === 'worktree',
          });
          wsIds.push(`ws-${index}`);
        });
        const pick = (n: number) => wsIds[n % wsIds.length]!;
        const liveRepos = new Set<string>();
        const projectIds = scenario.projects.map((p, index) => {
          const repo = p.repo === null ? null : pick(p.repo);
          const deleted = p.deleted || (repo !== null && liveRepos.has(repo));
          if (!deleted && repo) liveRepos.add(repo);
          sqlite
            .prepare(
              `INSERT INTO projects (id, name, repository_workspace_id, deleted_at) VALUES (?, ?, ?, ?)`
            )
            .run(`p-${index}`, `p-${index}`, repo, deleted ? '2026-12-03T00:00:00.000Z' : null);
          return `p-${index}`;
        });
        scenario.tasks.forEach((t, index) => {
          sqlite
            .prepare(
              `INSERT INTO tasks (id, project_id, name, status, workspace_id, deleted_at) VALUES (?, ?, ?, 'in_progress', ?, ?)`
            )
            .run(
              `t-${index}`,
              projectIds[t.project % projectIds.length]!,
              `t-${index}`,
              t.workspace === null ? null : pick(t.workspace),
              t.deleted ? '2026-12-03' : null
            );
        });
        const automationRefs = new Map<string, string>();
        scenario.automations.forEach((a, index) => {
          const workspaceId = pick(a.workspace);
          automationRefs.set(`a-${index}`, workspaceId);
          sqlite
            .prepare(
              `INSERT INTO automations (id, name, project_id, task_config, enabled, revision, created_at, updated_at) VALUES (?, 'a', ?, ?, 1, 1, 0, 0)`
            )
            .run(
              `a-${index}`,
              a.project === null ? null : projectIds[a.project % projectIds.length]!,
              automationTaskConfig(workspaceId, a.spaced)
            );
        });
        const target = projectIds[scenario.target % projectIds.length]!;

        const disk = new Set(allWorkspaces(sqlite).map(realPath));
        const before = new Map(
          allWorkspaces(sqlite).map((row) => [row.id, liveState(sqlite, row.id)?.live])
        );
        let diskBefore = new Set(disk);
        // The re-add happens at the n-th dependency call during the delete. Only possible
        // while the target is hidden and the root has no other live owner.
        let calls = 0;
        const hook = () => {
          calls += 1;
          const readd = scenario.readd;
          if (!readd || calls !== readd.at) return;
          const repo = pick(readd.repo);
          const owner = sqlite
            .prepare(
              `SELECT 1 FROM projects WHERE deleted_at IS NULL AND repository_workspace_id = ?`
            )
            .get(repo);
          if (owner) return;
          // The folder must still exist to be added.
          if (!disk.has(realPath(allWorkspaces(sqlite).find((row) => row.id === repo)!))) return;
          // Rows removed before this moment had no other owner then; the law starts here.
          for (const row of allWorkspaces(sqlite))
            before.set(row.id, liveState(sqlite, row.id)?.live);
          diskBefore = new Set(disk);
          // Adding the folder re-claims its root row (as `registerRepositoryWorkspace` does).
          sqlite
            .prepare(
              `UPDATE workspaces SET untracked_at = NULL, deletion_tombstone = NULL WHERE id = ?`
            )
            .run(repo);
          before.set(repo, 1);
          sqlite
            .prepare(
              `INSERT INTO projects (id, name, repository_workspace_id) VALUES ('readd', 'R', ?)`
            )
            .run(repo);
          // A task can only reuse a worktree that is still live and on disk.
          const reuse = readd.task === null ? null : pick(readd.task);
          const reusable =
            reuse !== null &&
            liveState(sqlite, reuse)?.live === 1 &&
            disk.has(realPath(allWorkspaces(sqlite).find((row) => row.id === reuse)!));
          if (reusable) {
            sqlite
              .prepare(
                `INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES ('readd-t', 'readd', 'r', 'in_progress', ?)`
              )
              .run(reuse);
          }
        };
        const { dependencies } = makeDependencies(sqlite, fixture.db, disk, hook);

        const result = await deleteProject(dependencies, target);
        expect(result.success).toBe(true);

        // Evaluated after the delete, so a project added during it counts.
        const shielded = protectedPaths(sqlite, target, automationRefs);
        for (const row of allWorkspaces(sqlite)) {
          if (!shielded.has(realPath(row))) continue;
          expect({ row: row.id, live: liveState(sqlite, row.id)?.live }).toEqual({
            row: row.id,
            live: before.get(row.id),
          });
          expect({ path: realPath(row), onDisk: disk.has(realPath(row)) }).toEqual({
            path: realPath(row),
            onDisk: diskBefore.has(realPath(row)),
          });
        }
      }),
      { numRuns: NUM_RUNS }
    );
  }, 600_000);
});

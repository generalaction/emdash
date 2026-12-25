/**
 * Issue #3595: every step of a project delete is safe to run twice. A delete that stops at
 * any step and is requested again for the same project id finishes, and finishing it
 * leaves the same state as a delete that never stopped. (Nothing requests it unattended;
 * see `deleteProject`.)
 *
 * The project has an automation attached (the P1b case), two tasks with provenance
 * worktrees, conversations, a terminal, settings, a remote and search index rows. Every
 * awaited dependency call is a gate; the test runs one uninterrupted delete to count
 * them, then for each gate:
 * - crash: the call never settles and the run is abandoned; a fresh module graph (the
 *   next process) calls `deleteProject` for the same id;
 * - failure: the call throws; the same process calls `deleteProject` again, as the user
 *   would.
 * Afterwards nothing may reference the project (the per-reference list D1 of
 * invariants/5: declared FKs, `tasks.workspace_id`, `projects.repository_workspace_id`,
 * `search_index`), host-side worktrees and the automation deployment must be gone, and
 * the crash case must equal the uninterrupted end state exactly.
 */
import type { Logger } from '@emdash/shared/logger';
import { openFixture } from '@tooling/utils/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDeletionDependencies } from '@core/features/projects/node/operations/deleteProject';
import { HookCore } from '@core/primitives/hooks/api/hookable';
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

function seed(fixture: Fixture): void {
  const insertWorkspace = fixture.sqlite.prepare(
    `INSERT INTO workspaces (id, type, kind, location, path, parent_id, config)
     VALUES (?, 'local', ?, 'local', ?, ?, ?)`
  );
  insertWorkspace.run('repo-root', 'repository', '/repo', null, null);
  insertWorkspace.run('ws-1', 'worktree', '/wt/one', 'repo-root', provenanceConfig);
  insertWorkspace.run('ws-2', 'worktree', '/wt/two', 'repo-root', provenanceConfig);
  insertWorkspace.run('other-root', 'repository', '/other', null, null);
  fixture.sqlite.exec(`
    INSERT INTO projects (id, name, repository_workspace_id) VALUES
      ('project-1', 'Doomed', 'repo-root'), ('project-2', 'Kept', 'other-root');
    INSERT INTO project_settings (project_id) VALUES ('project-1'), ('project-2');
    INSERT INTO project_remotes (project_id, remote_name, remote_url) VALUES
      ('project-1', 'origin', '/origin.git');
    INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES
      ('task-1', 'project-1', 'doomed-one', 'in_progress', 'ws-1'),
      ('task-2', 'project-1', 'doomed-two', 'in_progress', 'ws-2'),
      ('task-3', 'project-2', 'kept-one', 'in_progress', NULL);
    INSERT INTO conversations (id, title, project_id, task_id) VALUES
      ('conv-1', 'c1', 'project-1', 'task-1'), ('conv-2', 'c2', 'project-1', 'task-2'),
      ('conv-3', 'c3', 'project-2', 'task-3');
    INSERT INTO terminals (id, project_id, task_id, name) VALUES ('term-1', 'project-1', 'task-1', 't');
    INSERT INTO automations (id, name, project_id, enabled, revision, created_at, updated_at) VALUES
      ('automation-1', 'Nightly', 'project-1', 1, 1, 0, 0),
      ('automation-2', 'Kept nightly', 'project-2', 1, 1, 0, 0);
    INSERT INTO search_index (item_type, item_id, project_id, task_id, title, keywords) VALUES
      ('project', 'project-1', NULL, NULL, 'Doomed', ''),
      ('project', 'project-2', NULL, NULL, 'Kept', ''),
      ('task', 'task-1', 'project-1', NULL, 'doomed-one', ''),
      ('task', 'task-2', 'project-1', NULL, 'doomed-two', ''),
      ('task', 'task-3', 'project-2', NULL, 'kept-one', ''),
      ('conversation', 'conv-1', 'project-1', 'task-1', 'c1', '');
  `);
}

/** State on the host; it survives a desktop crash. */
function makeHost() {
  return {
    worktrees: new Set(['ws-1', 'ws-2']),
    deployments: new Set(['automation-1', 'automation-2']),
  };
}
type Host = ReturnType<typeof makeHost>;

/** Every awaited dependency call passes a gate; one gate may hang or throw. */
function makeGates(fault?: { at: number; kind: 'crash' | 'failure' }) {
  let count = 0;
  let reached!: () => void;
  const faulted = new Promise<void>((resolve) => (reached = resolve));
  async function gate(): Promise<void> {
    count += 1;
    if (count !== fault?.at) return;
    reached();
    if (fault.kind === 'crash') await new Promise<never>(() => {});
    throw new Error(`injected failure at gate ${count}`);
  }
  return { gate, faulted, count: () => count };
}

/** One process: a fresh module graph wired to the shared fixture and host. */
async function boot(fixture: Fixture, host: Host, gate: () => Promise<void>) {
  vi.resetModules();
  const { deleteProject } = await import('@core/features/projects/node/operations/deleteProject');
  const { AutomationsService } =
    await import('@core/features/automations/api/node/automations-service');
  const { getProjectById } = await import('@core/features/projects/node/operations/getProjects');
  const { createSearchService } = await import('@core/features/search/node/search-service');

  createSearchService({
    db: fixture.db,
    sqlite: fixture.sqlite,
    tasks: new HookCore(() => {}),
    acquireWorkspaceRuntime: async () => null,
    searchFileSearchRoot: async () => [],
    getSearchExclusions: async () => [],
  }).initialize();

  const ok = { success: true as const, data: undefined };
  const client = {
    workspaceRegistry: {
      deleteWorktree: async ({ workspaceId }: { workspaceId: string }) => {
        await gate();
        host.worktrees.delete(workspaceId);
        return ok;
      },
      deleteWorkspace: async () => ok,
    },
    automations: {
      remove: async ({ automationId }: { automationId: string }) => {
        await gate();
        if (!host.deployments.delete(automationId)) {
          return { success: false as const, error: { type: 'automation-not-found' as const } };
        }
        return ok;
      },
    },
  };
  const runtimes = {
    client: async () => {
      await gate();
      return { success: true as const, data: client };
    },
  };
  const automations = new AutomationsService({
    buildDeployment: vi.fn() as never,
    db: fixture.db,
    runtime: {
      runtimes: runtimes as never,
      getProjectById: (projectId) => getProjectById(fixture.db, projectId),
    },
  });
  const dependencies: ProjectDeletionDependencies = {
    db: fixture.db,
    runtimes: runtimes as never,
    automations,
    getMementosRuntimeClient: async () => {
      await gate();
      return {
        deleteBySubject: async () => (await gate(), ok),
        deleteOrphans: async () => (await gate(), ok),
      } as unknown as MementosRuntimeClient;
    },
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger,
    hosts: { lease: () => {}, requireReady: () => ({ success: false }) as never },
    projects: { invalidate: async () => gate() },
    pullRequests: { deleteProjectData: async () => gate() },
    sessionCleanup: {
      resolve: async () => {
        await gate();
        return {
          acpConversationIds: ['conv'],
          tuiConversationIds: [],
          terminalSessionIds: ['term'],
          tmuxSessionIdentities: [],
        };
      },
      killAcp: async () => gate(),
      killTerminals: async () => gate(),
    } as unknown as ProjectDeletionDependencies['sessionCleanup'],
    telemetry: { capture: vi.fn() },
  };
  return {
    deleteProject: () => deleteProject(dependencies, 'project-1'),
  };
}

function snapshot(fixture: Fixture, host: Host) {
  const all = (sql: string) => fixture.sqlite.prepare(sql).all();
  return {
    projects: all(`SELECT id, deleted_at FROM projects ORDER BY id`),
    tasks: all(`SELECT id, project_id, workspace_id FROM tasks ORDER BY id`),
    conversations: all(`SELECT id, project_id, task_id FROM conversations ORDER BY id`),
    terminals: all(`SELECT id FROM terminals ORDER BY id`),
    projectSettings: all(`SELECT project_id FROM project_settings ORDER BY project_id`),
    projectRemotes: all(`SELECT project_id FROM project_remotes`),
    automations: all(`SELECT id, project_id, enabled, deleted_at FROM automations ORDER BY id`),
    workspaces: all(
      `SELECT id, untracked_at IS NOT NULL AS untracked, deletion_tombstone IS NOT NULL AS tombstoned
       FROM workspaces ORDER BY id`
    ),
    searchIndex: all(`SELECT item_type, item_id FROM search_index ORDER BY item_type, item_id`),
    foreignKeyCheck: all(`PRAGMA foreign_key_check`),
    hostWorktrees: [...host.worktrees].sort(),
    hostDeployments: [...host.deployments].sort(),
  };
}

/** References to project-1 or its tasks/workspaces that are still live (list D1). */
function referencesToDeletedProject(fixture: Fixture) {
  const count = (sql: string) => (fixture.sqlite.prepare(sql).get() as { n: number }).n;
  return {
    projects: count(`SELECT count(*) n FROM projects WHERE id = 'project-1'`),
    tasks: count(`SELECT count(*) n FROM tasks WHERE project_id = 'project-1'`),
    conversations: count(`SELECT count(*) n FROM conversations WHERE project_id = 'project-1'`),
    terminals: count(`SELECT count(*) n FROM terminals WHERE project_id = 'project-1'`),
    projectSettings: count(
      `SELECT count(*) n FROM project_settings WHERE project_id = 'project-1'`
    ),
    projectRemotes: count(`SELECT count(*) n FROM project_remotes WHERE project_id = 'project-1'`),
    automations: count(`SELECT count(*) n FROM automations WHERE project_id = 'project-1'`),
    liveWorkspaces: count(
      `SELECT count(*) n FROM workspaces
       WHERE id IN ('repo-root', 'ws-1', 'ws-2') AND untracked_at IS NULL AND deletion_tombstone IS NULL`
    ),
    searchIndex: count(
      `SELECT count(*) n FROM search_index
       WHERE project_id = 'project-1' OR item_id = 'project-1'
          OR task_id IN ('task-1', 'task-2') OR item_id IN ('task-1', 'task-2')`
    ),
    foreignKeyCheck: count(`SELECT count(*) n FROM pragma_foreign_key_check`),
  };
}

const noReferences = {
  projects: 0,
  tasks: 0,
  conversations: 0,
  terminals: 0,
  projectSettings: 0,
  projectRemotes: 0,
  automations: 0,
  liveWorkspaces: 0,
  searchIndex: 0,
  foreignKeyCheck: 0,
};

describe('deleteProject: interrupted at any step, then retried (#3595)', () => {
  const fixtures: Fixture[] = [];
  afterEach(() => {
    for (const fixture of fixtures.splice(0)) fixture.close();
  });

  async function freshFixture(): Promise<Fixture> {
    const fixture = await openFixture('empty');
    fixtures.push(fixture);
    seed(fixture);
    return fixture;
  }

  async function uninterrupted() {
    const fixture = await freshFixture();
    const host = makeHost();
    const gates = makeGates();
    const result = await (await boot(fixture, host, gates.gate)).deleteProject();
    expect(result.success).toBe(true);
    return { state: snapshot(fixture, host), gateCount: gates.count(), fixture };
  }

  it('an uninterrupted delete removes everything and detaches the automation', async () => {
    const { state, gateCount, fixture } = await uninterrupted();
    expect(referencesToDeletedProject(fixture)).toEqual(noReferences);
    expect(state.automations).toEqual([
      { id: 'automation-1', project_id: null, enabled: 1, deleted_at: null },
      { id: 'automation-2', project_id: 'project-2', enabled: 1, deleted_at: null },
    ]);
    expect(state.hostWorktrees).toEqual([]);
    expect(state.hostDeployments).toEqual(['automation-2']);
    expect(state.tasks).toEqual([{ id: 'task-3', project_id: 'project-2', workspace_id: null }]);
    expect(state.searchIndex).toEqual([
      { item_type: 'project', item_id: 'project-2' },
      { item_type: 'task', item_id: 'task-3' },
    ]);
    expect(gateCount).toBeGreaterThan(10);
  });

  it('a crash at any step is finished by a later delete of the same id, with the same end state', async () => {
    const { state: expected, gateCount } = await uninterrupted();
    for (let at = 1; at <= gateCount; at += 1) {
      const fixture = await freshFixture();
      const host = makeHost();
      const crashing = makeGates({ at, kind: 'crash' });
      void (await boot(fixture, host, crashing.gate)).deleteProject();
      await crashing.faulted;

      await (await boot(fixture, host, makeGates().gate)).deleteProject();

      expect({ at, state: snapshot(fixture, host) }).toEqual({ at, state: expected });
      expect(referencesToDeletedProject(fixture)).toEqual(noReferences);
    }
  }, 60_000);

  it('a failure at any step leaves a delete that the next attempt completes', async () => {
    const { gateCount } = await uninterrupted();
    for (let at = 1; at <= gateCount; at += 1) {
      const fixture = await freshFixture();
      const host = makeHost();
      const failing = makeGates({ at, kind: 'failure' });
      const process = await boot(fixture, host, failing.gate);
      const first = await process.deleteProject().catch(() => undefined);
      const firstCompleted = first?.success === true;
      const retry = await process.deleteProject();

      // A completed first attempt leaves nothing to retry; otherwise the retry finishes.
      expect({ at, retry: retry.success || retry.error.type }).toEqual({
        at,
        retry: firstCompleted ? 'project-not-found' : true,
      });
      expect({ at, references: referencesToDeletedProject(fixture) }).toEqual({
        at,
        references: noReferences,
      });
      expect({ at, deployments: [...host.deployments] }).toEqual({
        at,
        deployments: ['automation-2'],
      });
    }
  }, 60_000);

  it('resolves the automation runtime from the deleted project row, not by id', async () => {
    const fixture = await freshFixture();
    fixture.sqlite.exec(`UPDATE projects SET deleted_at = '2026-12-03' WHERE id = 'project-1'`);
    const host = makeHost();
    const result = await (await boot(fixture, host, makeGates().gate)).deleteProject();
    expect(result.success).toBe(true);
    expect(referencesToDeletedProject(fixture)).toEqual(noReferences);
    expect([...host.deployments]).toEqual(['automation-2']);
  });
});

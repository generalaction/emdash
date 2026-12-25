import { hostRef } from '@emdash/core/primitives/host/api';
import { err, ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { TaskService } from '@core/features/tasks/api/node/task-service';
import {
  createWorkspaceRegistry,
  workspaceRegistryTable as workspaces,
} from '@core/features/workspaces/api/node/registry';
import { tasks } from '@core/services/app-db/node/schema';
import type { MementosRuntimeClient } from '@core/services/runtime-broker/api/clients';
import { deleteProjectWorkspaces } from './delete-project-workspaces';
import { listProjectWorkspaces } from './list-project-workspaces';

const WORKTREE_PATH = '/repo/.worktrees/feature';
const DELETE_INPUT = { projectId: 'project-1', paths: [WORKTREE_PATH] };

/**
 * Delete in Project → Workspaces removes the workspace whether or not a task is linked to
 * it. Task deletion destroys only worktrees Emdash created, so a scanner-adopted worktree
 * its tasks leave behind goes through the same registry removal as a row without tasks.
 */
describe('deleteProjectWorkspaces', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });

  afterEach(() => {
    fixture.close();
  });

  async function seedWorktree(options: {
    adopted: boolean;
    linkedTask: boolean;
    sshConnectionId?: string;
  }): Promise<void> {
    if (options.sshConnectionId) {
      fixture.sqlite
        .prepare(`INSERT INTO ssh_connections (id, name, host, username) VALUES (?, ?, ?, ?)`)
        .run(options.sshConnectionId, 'box', 'example.test', 'dev');
    }
    const host = options.sshConnectionId
      ? {
          type: 'project-ssh' as const,
          location: 'remote' as const,
          sshConnectionId: options.sshConnectionId,
        }
      : { type: 'local' as const, location: 'local' as const };
    await fixture.db.insert(workspaces).values({
      id: 'repo-root',
      ...host,
      kind: 'repository',
      path: '/repo',
    });
    fixture.sqlite
      .prepare(
        `INSERT INTO projects (id, name, repository_workspace_id) VALUES ('project-1', 'Project', 'repo-root')`
      )
      .run();
    await fixture.db.insert(workspaces).values({
      id: 'wt-1',
      ...host,
      kind: 'worktree',
      path: WORKTREE_PATH,
      parentId: 'repo-root',
      observedStatus: 'present',
      origin: options.adopted ? 'adopted' : 'registered',
      // A scanner-adopted worktree has no provenance annotation; one Emdash created does.
      config: options.adopted
        ? null
        : {
            version: '2',
            git: {
              kind: 'create-branch',
              branchName: 'feature',
              fromBranch: { type: 'local', branch: 'main' },
            },
            workspace: { kind: 'new-worktree' },
          },
    });
    if (options.linkedTask) {
      await fixture.db.insert(tasks).values({
        id: 'task-1',
        projectId: 'project-1',
        name: 'Task',
        status: 'in_progress',
        workspaceId: 'wt-1',
      });
    }
  }

  function makeRuntimes() {
    const registry = {
      deleteWorktree: vi.fn(async (_input: { workspaceId: string; deleteBranch: boolean }) =>
        ok(undefined)
      ),
      deleteWorkspace: vi.fn(async (_input: { workspaceId: string }) => ok(undefined)),
    };
    const runtimes = {
      client: vi.fn(async () => ok({ workspaceRegistry: registry } as never)),
    };
    return { registry, runtimes };
  }

  /** The production wiring: the real TaskService deletion over the same runtimes and sessions. */
  function makeDependencies(runtimes: ReturnType<typeof makeRuntimes>['runtimes']) {
    const deletion: ConstructorParameters<typeof TaskService>[0]['deletion'] = {
      db: fixture.db,
      runtimes,
      sessionCleanup: {
        resolve: vi.fn(async () => ({
          acpConversationIds: [],
          tuiConversationIds: [],
          terminalSessionIds: [],
          tmuxSessionIdentities: [],
        })),
        killAcp: vi.fn(async () => {}),
        killTerminals: vi.fn(async () => {}),
      },
      getMementosRuntimeClient: async () =>
        ({ deleteBySubject: async () => ok(undefined) }) as unknown as MementosRuntimeClient,
      telemetry: { capture: vi.fn() },
      evictFileSearchRoot: vi.fn(),
      forgetEditorBuffers: vi.fn(),
    };
    // As in production, one session manager (with no task mounted) serves both.
    const sessions = { getTask: () => undefined, forceRemoveTask: vi.fn(async () => {}) };
    return {
      db: fixture.db,
      runtimes,
      taskSessions: sessions,
      // Only task deletion runs here; the service's other dependencies are never used.
      taskService: new TaskService({ db: fixture.db, sessions, deletion } as never),
    };
  }

  it('removes a scanner-adopted worktree after deleting its linked task', async () => {
    await seedWorktree({ adopted: true, linkedTask: true });
    const { registry, runtimes } = makeRuntimes();
    const dependencies = makeDependencies(runtimes);

    const summary = await deleteProjectWorkspaces(dependencies, DELETE_INPUT);

    expect(summary).toMatchObject({ succeededCount: 1, failedCount: 0 });
    expect(registry.deleteWorktree).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'wt-1',
      deleteBranch: false,
    });
    expect(createWorkspaceRegistry(fixture.db).getLive('wt-1')).toBeUndefined();
    expect(await fixture.db.select().from(tasks).where(eq(tasks.id, 'task-1'))).toHaveLength(0);
    // It does not come back as an unlinked candidate that needs a second delete.
    const listed = await listProjectWorkspaces(dependencies, 'project-1');
    expect(listed.rows.map((row) => row.path)).not.toContain(WORKTREE_PATH);
  });

  it('reports a failed removal of the adopted worktree instead of success', async () => {
    await seedWorktree({ adopted: true, linkedTask: true });
    const { registry, runtimes } = makeRuntimes();
    registry.deleteWorktree.mockResolvedValueOnce({
      success: false,
      error: { type: 'remove-failed', message: 'boom' },
    } as never);

    const summary = await deleteProjectWorkspaces(makeDependencies(runtimes), DELETE_INPUT);

    expect(summary.results).toEqual([
      {
        path: WORKTREE_PATH,
        workspaceId: 'wt-1',
        success: false,
        reason: 'delete-failed',
        message: 'boom',
      },
    ]);
    // The worktree stays registered, so the delete can be retried.
    expect(createWorkspaceRegistry(fixture.db).getLive('wt-1')).toBeDefined();
  });

  it('removes an Emdash-created worktree once, through its task deletion', async () => {
    await seedWorktree({ adopted: false, linkedTask: true });
    const { registry, runtimes } = makeRuntimes();

    const summary = await deleteProjectWorkspaces(makeDependencies(runtimes), DELETE_INPUT);

    expect(summary).toMatchObject({ succeededCount: 1, failedCount: 0 });
    expect(registry.deleteWorktree).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'wt-1',
      deleteBranch: false,
    });
    expect(createWorkspaceRegistry(fixture.db).getLive('wt-1')).toBeUndefined();
  });

  it('removes a scanner-adopted worktree with no linked task', async () => {
    await seedWorktree({ adopted: true, linkedTask: false });
    const { registry, runtimes } = makeRuntimes();

    const summary = await deleteProjectWorkspaces(makeDependencies(runtimes), DELETE_INPUT);

    expect(summary).toMatchObject({ succeededCount: 1, failedCount: 0 });
    expect(registry.deleteWorktree).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'wt-1',
      deleteBranch: false,
    });
    expect(createWorkspaceRegistry(fixture.db).getLive('wt-1')).toBeUndefined();
  });

  it.each([true, false])(
    'removes a worktree on an SSH host through that host (linked task: %s)',
    async (linkedTask) => {
      await seedWorktree({ adopted: false, linkedTask, sshConnectionId: 'ssh-1' });
      const { registry, runtimes } = makeRuntimes();

      const summary = await deleteProjectWorkspaces(makeDependencies(runtimes), DELETE_INPUT);

      expect(summary).toMatchObject({ succeededCount: 1, failedCount: 0 });
      expect(runtimes.client.mock.calls).toEqual([[hostRef('remote', 'ssh-1')]]);
      expect(registry.deleteWorktree).toHaveBeenCalledExactlyOnceWith({
        workspaceId: 'wt-1',
        deleteBranch: false,
      });
    }
  );

  it('keeps the workspace of an unreachable SSH host registered for a retry', async () => {
    await seedWorktree({ adopted: false, linkedTask: false, sshConnectionId: 'ssh-1' });
    const { registry, runtimes } = makeRuntimes();
    runtimes.client.mockResolvedValue(
      err({ type: 'host-unavailable', message: 'offline' }) as never
    );

    const summary = await deleteProjectWorkspaces(makeDependencies(runtimes), DELETE_INPUT);

    expect(summary).toMatchObject({ succeededCount: 0, failedCount: 1 });
    expect(registry.deleteWorktree).not.toHaveBeenCalled();
    expect(createWorkspaceRegistry(fixture.db).getLive('wt-1')).toBeDefined();
  });

  describe('conversations in the workspace', () => {
    function seedConversation(id: string, taskId: string | null, path = WORKTREE_PATH): void {
      fixture.sqlite
        .prepare(
          `INSERT INTO conversations (id, title, project_id, task_id, type, location, workspace_path)
           VALUES (?, 'Chat', 'project-1', ?, 'acp', 'local', ?)`
        )
        .run(id, taskId, path);
    }
    const isTombstoned = (id: string) =>
      createConversationRegistry(fixture.db).getLive(id)?.deletionTombstone != null;

    beforeEach(async () => {
      await seedWorktree({ adopted: false, linkedTask: true });
      await fixture.db.insert(tasks).values({
        id: 'task-other',
        projectId: 'project-1',
        name: 'Other',
        status: 'in_progress',
      });
      seedConversation('conv-task', 'task-1');
      seedConversation('conv-unlinked', null);
      seedConversation('conv-elsewhere', null, '/repo/.worktrees/other');
      seedConversation('conv-other-task', 'task-other');
    });

    it('deletes unlinked workspace conversations with the tasks', async () => {
      const summary = await deleteProjectWorkspaces(makeDependencies(makeRuntimes().runtimes), {
        ...DELETE_INPUT,
        deleteConversations: true,
      });

      expect(summary).toMatchObject({ succeededCount: 1, failedCount: 0 });
      expect(isTombstoned('conv-task')).toBe(true);
      expect(isTombstoned('conv-unlinked')).toBe(true);
      expect(isTombstoned('conv-elsewhere')).toBe(false);
      expect(isTombstoned('conv-other-task')).toBe(false);
    });

    it('keeps every conversation without the opt-in', async () => {
      await deleteProjectWorkspaces(makeDependencies(makeRuntimes().runtimes), DELETE_INPUT);

      expect(isTombstoned('conv-task')).toBe(false);
      expect(isTombstoned('conv-unlinked')).toBe(false);
    });

    it('keeps unlinked conversations when the worktree could not be removed', async () => {
      const { registry, runtimes } = makeRuntimes();
      registry.deleteWorktree.mockResolvedValue({
        success: false,
        error: { type: 'remove-failed', message: 'boom' },
      } as never);

      const summary = await deleteProjectWorkspaces(makeDependencies(runtimes), {
        ...DELETE_INPUT,
        deleteConversations: true,
      });

      expect(summary).toMatchObject({ succeededCount: 0, failedCount: 1 });
      expect(isTombstoned('conv-unlinked')).toBe(false);
    });
  });
});

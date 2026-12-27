import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import {
  workspaceRegistryContract,
  type WorkspaceRecord,
} from '@emdash/core/runtimes/workspace-registry/api';
import { err, ok } from '@emdash/shared';
import { KeyedMutex } from '@emdash/shared/concurrency';
import { createManualClock, deferred } from '@emdash/shared/testing';
import { defineContract, WireError } from '@emdash/wire/rpc';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateTaskParams } from '@core/primitives/tasks/api';
import type * as CreateTaskOperation from '../../node/operations/createTask';
import type * as DeleteTaskOperation from '../../node/operations/deleteTask';
import { TaskService } from './task-service';
import { TaskSessionManager } from './task-session-manager';

const operationMocks = vi.hoisted(() => ({
  archiveTask: vi.fn(),
  createTask: vi.fn(),
  buildTaskFromWorkspace: vi.fn(),
  createWorkspaceRegistry: vi.fn(),
  deleteTask: vi.fn(),
  tryAcquireWorkspaceRuntime: vi.fn(),
}));

vi.mock('../../node/operations/archiveTask', () => ({
  archiveTask: operationMocks.archiveTask,
}));

vi.mock('../../node/operations/createTask', async (importOriginal) => ({
  ...(await importOriginal<typeof CreateTaskOperation>()),
  createTask: operationMocks.createTask,
}));

vi.mock('../../node/operations/deleteTask', async (importOriginal) => ({
  ...(await importOriginal<typeof DeleteTaskOperation>()),
  deleteTask: operationMocks.deleteTask,
}));

vi.mock('@core/features/tasks/api/node/task-provider-assembly', () => ({
  buildTaskFromWorkspace: operationMocks.buildTaskFromWorkspace,
}));

vi.mock('@core/features/workspaces/api/node/registry', () => ({
  createWorkspaceRegistry: operationMocks.createWorkspaceRegistry,
}));

vi.mock('@core/features/workspaces/api/node/runtime-access', () => ({
  tryAcquireWorkspaceRuntime: operationMocks.tryAcquireWorkspaceRuntime,
}));

function makeService() {
  const projects = {
    requireAttached: vi.fn(() =>
      err({
        type: 'attachment-unavailable' as const,
        host: { type: 'remote' as const, id: 'ssh-1' },
        phase: 'waiting' as const,
      })
    ),
  };
  const sessions = {
    getTask: vi.fn(() => ({ id: 'retained-session' })),
  };
  const db = {
    select: vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ projectId: 'project-1' }],
        }),
      }),
    })),
  };
  const service = new TaskService({
    db,
    projects,
    sessions,
    deletion: {},
  } as never);
  return { db, projects, service, sessions };
}

it('does not repeat Host creation when a retry overlaps an already-committed task', async () => {
  const params: CreateTaskParams = {
    id: 'task-1',
    projectId: 'project-1',
    taskConfig: { version: '1', name: 'Task 1' },
    workspaceConfig: {
      version: '2',
      git: { kind: 'none' },
      workspace: { kind: 'repository-instance', workspaceId: 'workspace-1' },
    },
  };
  const existing = {
    id: params.id,
    projectId: params.projectId,
    name: params.taskConfig.name,
    type: 'task',
    workspaceId: 'workspace-1',
    deletedAt: null,
  };
  const get = vi.fn().mockReturnValueOnce(undefined).mockReturnValue(existing);
  const db = { select: () => ({ from: () => ({ where: () => ({ get }) }) }) };
  const service = new TaskService({ db } as never);
  const notify = vi.spyOn(service, 'notifyTaskCreated');
  const gate = deferred<void>();
  operationMocks.createTask.mockImplementationOnce(async () => {
    await gate.promise;
    return ok({ task: existing });
  });

  const first = service.createTask(params);
  const retry = service.createTask(params);
  await vi.waitFor(() => expect(operationMocks.createTask).toHaveBeenCalledOnce());
  expect(get).toHaveBeenCalledOnce();
  gate.resolve();
  await expect(first).resolves.toMatchObject({ success: true, data: { task: { id: params.id } } });
  await expect(retry).resolves.toMatchObject({ success: true, data: { task: { id: params.id } } });
  expect(operationMocks.createTask).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledOnce();
});

describe('TaskService offline desktop mutations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    operationMocks.deleteTask.mockResolvedValue(ok({ worktreeRemoved: true }));
    operationMocks.archiveTask.mockResolvedValue(undefined);
  });

  it('deletes through the desktop operation when a retained session Host is unavailable', async () => {
    const { projects, service } = makeService();

    await service.deleteTask('project-1', 'task-1', {
      deleteWorktree: false,
      deleteConversations: false,
    });

    expect(operationMocks.deleteTask).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        taskId: 'task-1',
        deleteWorktree: false,
        deleteConversations: false,
      })
    );
    expect(projects.requireAttached).not.toHaveBeenCalled();
  });

  it('deleteTasks returns a worktree left on the host instead of failing the deleted task', async () => {
    const { service } = makeService();
    const deleted = vi.fn();
    service.on('task:deleted', deleted);
    operationMocks.deleteTask.mockResolvedValueOnce(
      err({ type: 'worktree-not-removed', message: 'worktree stayed' })
    );

    await expect(service.deleteTasks('project-1', ['task-1', 'task-2'])).resolves.toEqual({
      worktreeErrors: ['worktree stayed'],
      // Only task-2's worktree was removed from disk.
      removedWorktreeTaskIds: ['task-2'],
      failures: [],
    });
    expect(deleted).toHaveBeenCalledTimes(2);
  });

  it('deleteTasks reports each task that was not deleted alongside the ones that were', async () => {
    const { service } = makeService();
    const deleted = vi.fn();
    service.on('task:deleted', deleted);
    operationMocks.deleteTask.mockResolvedValueOnce(
      err({ type: 'project-deleting', message: 'Project is being deleted.' })
    );

    await expect(service.deleteTasks('project-1', ['task-1', 'task-2'])).resolves.toEqual({
      worktreeErrors: [],
      removedWorktreeTaskIds: ['task-2'],
      failures: [{ taskId: 'task-1', message: 'Project is being deleted.' }],
    });
    expect(deleted).toHaveBeenCalledExactlyOnceWith('task-2', 'project-1');
  });

  it('deleteTask throws when only the worktree stayed, after announcing the deletion', async () => {
    const { service } = makeService();
    const deleted = vi.fn();
    service.on('task:deleted', deleted);
    operationMocks.deleteTask.mockResolvedValueOnce(
      err({ type: 'worktree-not-removed', message: 'worktree stayed' })
    );

    await expect(service.deleteTask('project-1', 'task-1')).rejects.toThrow('worktree stayed');
    expect(deleted).toHaveBeenCalledWith('task-1', 'project-1');
  });

  it('archives through the desktop operation when retained-session teardown is unavailable', async () => {
    const { db, projects, service, sessions } = makeService();
    const telemetry = { capture: vi.fn() };

    await service.archiveTask('project-1', 'task-1', telemetry);

    expect(operationMocks.archiveTask).toHaveBeenCalledWith(
      db,
      sessions,
      'project-1',
      'task-1',
      telemetry
    );
    expect(projects.requireAttached).not.toHaveBeenCalled();
  });
});

it('reports a reprovision the Host is too old for without recreating the worktree', async () => {
  operationMocks.createWorkspaceRegistry.mockReturnValue({
    getLive: () => ({
      id: 'workspace-1',
      kind: 'worktree',
      path: '/repo/.worktrees/task',
      parentId: 'repository',
      config: {
        version: '2',
        git: { kind: 'use-branch', branchName: 'task' },
        workspace: { kind: 'new-worktree' },
      },
    }),
  });
  const { projects, service } = makeService();
  const deleteWorktree = vi.fn(async () => {
    throw new WireError('CONTRACT_MISMATCH', 'Update it', { delivery: 'not-sent' });
  });
  const createWorktree = vi.fn();
  projects.requireAttached.mockReturnValue(
    ok({ workspaceRegistry: { deleteWorktree, createWorktree } }) as never
  );

  await expect(service.reprovisionWorkspace('workspace-1', { removeFirst: true })).resolves.toEqual(
    err({ type: 'delete-failed', message: 'Update it' })
  );
  expect(deleteWorktree).toHaveBeenCalledWith({ workspaceId: 'workspace-1', deleteBranch: false });
  expect(createWorktree).not.toHaveBeenCalled();
});

describe('TaskService workspace activation', () => {
  it('activates a workspace whose persisted path uses Windows drive syntax', async () => {
    const workspacePath = 'C:\\Users\\taehyun\\emdash\\task-1';
    const activateWorkspace = vi.fn(async () => ok({}));
    operationMocks.createWorkspaceRegistry.mockReturnValue({
      getLive: () => ({
        id: 'workspace-1',
        path: workspacePath,
        kind: 'worktree',
        config: null,
        observedStatus: 'present',
        lastCreateOutcome: { status: 'succeeded' },
      }),
    });
    operationMocks.tryAcquireWorkspaceRuntime.mockResolvedValue(
      ok({
        identity: {
          workspaceId: 'workspace-1',
          host: LOCAL_HOST_REF,
          path: workspacePath,
          projectId: 'project-1',
        },
        client: { workspaceRegistry: { activateWorkspace }, tuiAgents: {} },
        files: {},
      })
    );
    operationMocks.buildTaskFromWorkspace.mockResolvedValue(ok({ taskProvider: {} }));
    const service = new TaskService({
      db: {},
      creations: { pending: () => undefined },
      lifecycleParticipants: [],
      runtimes: {},
      workspaceIdentity: {},
      sessionLaunchContexts: {},
      createConversationProvider: vi.fn(),
    } as never);
    const taskRow = {
      id: 'task-1',
      projectId: 'project-1',
      workspaceId: 'workspace-1',
      name: 'Windows task',
      status: 'todo',
      linkedIssue: null,
      archivedAt: null,
      lastInteractedAt: null,
      createdAt: '2026-08-29T00:00:00.000Z',
      updatedAt: '2026-08-29T00:00:00.000Z',
      statusChangedAt: '2026-08-29T00:00:00.000Z',
      isPinned: 0,
      type: 'task',
      automationRunId: null,
    };

    const result = await (
      service as unknown as {
        _activateWorkspace(
          row: typeof taskRow,
          project: Record<string, never>
        ): Promise<
          | { success: true; data: { runtimeWorkspace: { path: { root: { kind: string } } } } }
          | { success: false; error: unknown }
        >;
      }
    )._activateWorkspace(taskRow, {});

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.runtimeWorkspace.path.root.kind).toBe('drive');
    expect(activateWorkspace).toHaveBeenCalledWith(
      { workspaceId: 'workspace-1' },
      { signal: undefined }
    );
  });
});

function makeLifecycleService(
  options: { workspaceRegistry?: Record<'activateWorkspace' | 'deactivateWorkspace', unknown> } = {}
) {
  const clock = createManualClock();
  const events: string[] = [];
  const identity = {
    workspaceId: 'workspace-1',
    projectId: 'project-1',
    host: LOCAL_HOST_REF,
    path: '/repo/task',
  };
  const row = {
    id: 'task-1',
    projectId: 'project-1',
    workspaceId: identity.workspaceId,
    name: 'Task',
    status: 'todo',
    linkedIssue: null,
    archivedAt: null,
    lastInteractedAt: null,
    createdAt: '2026-09-16T00:00:00.000Z',
    updatedAt: '2026-09-16T00:00:00.000Z',
    statusChangedAt: '2026-09-16T00:00:00.000Z',
    isPinned: 0,
    type: 'task',
    automationRunId: null,
  };
  const db = {
    // The session manager awaits its queries without a limit: the task has no conversation or
    // terminal, and no other task shares its workspace.
    select: () => ({
      from: () => ({
        where: () => Object.assign(Promise.resolve([]), { limit: async () => [row] }),
      }),
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  };
  const hostActivate = vi.fn(async () => {
    events.push('host:activate');
    return ok({});
  });
  const hostDeactivate = vi.fn(async () => {
    events.push('host:deactivate');
    return ok();
  });
  const activateParticipants = vi.fn(async () => {
    events.push('participants:activate');
  });
  const deactivateParticipants = vi.fn(async () => {
    events.push('participants:deactivate');
  });
  const client = {
    workspaceRegistry: options.workspaceRegistry ?? {
      activateWorkspace: hostActivate,
      deactivateWorkspace: hostDeactivate,
    },
    tuiAgents: {},
  };
  const runtimes = { client: async () => ok(client) };
  const workspaceIdentity = { resolve: async () => identity };
  const sessions = new TaskSessionManager({
    clock,
    db,
    runtimes,
    workspaceIdentity,
    deactivateWorkspaceParticipants: deactivateParticipants,
  } as never);
  const taskProvider = {
    taskId: row.id,
    conversations: { destroyAll: vi.fn(async () => {}), detachAll: vi.fn(async () => {}) },
  };
  operationMocks.createWorkspaceRegistry.mockReturnValue({
    getLive: () => ({
      id: identity.workspaceId,
      path: identity.path,
      kind: 'worktree',
      config: null,
      observedStatus: 'present',
    }),
  });
  operationMocks.tryAcquireWorkspaceRuntime.mockResolvedValue(ok({ identity, client, files: {} }));
  operationMocks.buildTaskFromWorkspace.mockResolvedValue(ok({ taskProvider }));
  const service = new TaskService({
    db,
    sessions,
    runtimes,
    workspaceIdentity,
    projects: { requireAttached: () => ok({ projectId: row.projectId }) },
    creations: { pending: () => undefined },
    lifecycleParticipants: [{ id: 'test', activate: activateParticipants }],
    sessionLaunchContexts: {},
    createConversationProvider: vi.fn(),
  } as never);
  return {
    clock,
    events,
    sessions,
    service,
    hostActivate,
    hostDeactivate,
    activateParticipants,
    deactivateParticipants,
    taskProvider,
  };
}

describe('TaskService cleanup and activation ordering', () => {
  it.each([
    { mounted: false, stalledAt: 'participants' },
    { mounted: false, stalledAt: 'host' },
    { mounted: true, stalledAt: 'participants' },
    { mounted: true, stalledAt: 'host' },
  ] as const)(
    'waits for actual $stalledAt cleanup after archive times out (mounted: $mounted)',
    async ({ mounted, stalledAt }) => {
      const fixture = makeLifecycleService();
      if (mounted) expect((await fixture.service.provisionWorkspace('task-1')).success).toBe(true);
      fixture.events.length = 0;
      fixture.hostActivate.mockClear();
      fixture.activateParticipants.mockClear();
      const entered = deferred();
      const cleanup = deferred();
      if (stalledAt === 'participants') {
        fixture.deactivateParticipants.mockImplementationOnce(async () => {
          entered.resolve();
          await cleanup.promise;
          fixture.events.push('participants:deactivate');
        });
      } else {
        fixture.hostDeactivate.mockImplementationOnce(async () => {
          entered.resolve();
          await cleanup.promise;
          fixture.events.push('host:deactivate');
          return ok();
        });
      }
      const teardown = fixture.sessions.teardownTask('task-1', 'archive', 'workspace-1');
      await entered.promise;
      await fixture.clock.advanceBy(600_000);
      expect(await teardown).toMatchObject({ success: false, error: { type: 'timeout' } });

      // Archive has returned, but its cleanup is still running.
      const activation = fixture.service.provisionWorkspace('task-1');
      try {
        // Drain DB/runtime reads without advancing the injected timeout clock.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(fixture.hostActivate).not.toHaveBeenCalled();
        expect(fixture.activateParticipants).not.toHaveBeenCalled();
      } finally {
        cleanup.resolve();
      }
      expect((await activation).success).toBe(true);
      expect(fixture.events).toEqual([
        'participants:deactivate',
        'host:deactivate',
        'host:activate',
        'participants:activate',
      ]);
    }
  );

  it('allows a waiting activation to be cancelled without interrupting cleanup', async () => {
    const fixture = makeLifecycleService();
    const entered = deferred();
    const cleanup = deferred();
    fixture.deactivateParticipants.mockImplementationOnce(async () => {
      entered.resolve();
      await cleanup.promise;
    });
    const teardown = fixture.sessions.teardownTask('task-1', 'archive', 'workspace-1');
    await entered.promise;
    const controller = new AbortController();
    const activation = fixture.service.provisionWorkspace('task-1', controller.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    try {
      expect(await activation).toMatchObject({ success: false, error: { type: 'cancelled' } });
      expect(fixture.hostActivate).not.toHaveBeenCalled();
    } finally {
      cleanup.resolve();
    }
    expect((await teardown).success).toBe(true);
    expect((await fixture.service.provisionWorkspace('task-1')).success).toBe(true);
    expect(fixture.hostActivate).toHaveBeenCalledOnce();
  });

  it('does not enqueue an activation whose signal is already aborted', async () => {
    const fixture = makeLifecycleService();
    const controller = new AbortController();
    controller.abort();
    expect(await fixture.service.provisionWorkspace('task-1', controller.signal)).toMatchObject({
      success: false,
      error: { type: 'cancelled' },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fixture.hostActivate).not.toHaveBeenCalled();
    expect(fixture.activateParticipants).not.toHaveBeenCalled();
  });

  it('releases a failed archived session before allowing a fresh activation', async () => {
    const fixture = makeLifecycleService();
    await fixture.service.provisionWorkspace('task-1');
    fixture.hostActivate.mockClear();
    fixture.taskProvider.conversations.destroyAll.mockRejectedValueOnce(
      new Error('cleanup failed')
    );
    expect(await fixture.sessions.teardownTask('task-1', 'archive')).toMatchObject({
      success: false,
      error: { type: 'error' },
    });
    expect(fixture.sessions.getTask('task-1')).toBeUndefined();
    expect((await fixture.service.provisionWorkspace('task-1')).success).toBe(true);
    expect(fixture.hostActivate).toHaveBeenCalledOnce();
  });

  it('does not run cleanup whose timeout expired while activation was still in progress', async () => {
    const fixture = makeLifecycleService();
    const entered = deferred();
    const activating = deferred();
    fixture.activateParticipants.mockImplementationOnce(async () => {
      entered.resolve();
      await activating.promise;
    });
    const activation = fixture.service.provisionWorkspace('task-1');
    await entered.promise;
    const teardown = fixture.sessions.teardownTask('task-1', 'archive', 'workspace-1');
    await fixture.clock.advanceBy(600_000);
    try {
      expect(await teardown).toMatchObject({ success: false, error: { type: 'timeout' } });
    } finally {
      activating.resolve();
    }
    expect((await activation).success).toBe(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fixture.deactivateParticipants).not.toHaveBeenCalled();
    expect(fixture.hostDeactivate).not.toHaveBeenCalled();
    expect(fixture.sessions.getTask('task-1')).toBeDefined();
  });

  it('does not block unrelated workspaces behind slow cleanup', async () => {
    const fixture = makeLifecycleService();
    const entered = deferred();
    const cleanup = deferred();
    fixture.deactivateParticipants.mockImplementationOnce(async () => {
      entered.resolve();
      await cleanup.promise;
    });
    const teardown = fixture.sessions.teardownTask('task-1', 'archive', 'workspace-1');
    await entered.promise;
    try {
      expect(
        await fixture.sessions.withWorkspaceLifecycle('workspace-2', async () => 'ready')
      ).toBe('ready');
    } finally {
      cleanup.resolve();
    }
    expect((await teardown).success).toBe(true);
  });
});

/**
 * A real Wire host whose activation waits on prepare until the test finishes it. Like
 * the registry, activation and deactivation of one workspace share an exclusive claim,
 * so a deactivation waits for prepare.
 */
function createPreparingHost() {
  const prepare = deferred();
  const started = deferred();
  const claims = new KeyedMutex();
  const events: string[] = [];
  const wire = createTestWire(
    defineContract({
      activateWorkspace: workspaceRegistryContract.activateWorkspace,
      deactivateWorkspace: workspaceRegistryContract.deactivateWorkspace,
    }),
    {
      // `pnpm install` in a prepare script.
      activateWorkspace: (input) =>
        claims.runExclusive(input.workspaceId, async () => {
          started.resolve();
          await prepare.promise;
          events.push('host:prepared');
          return ok(activatedRecord(input.workspaceId));
        }),
      deactivateWorkspace: (input) =>
        claims.runExclusive(input.workspaceId, async () => {
          events.push('host:deactivated');
          return ok(undefined);
        }),
    }
  );
  return { wire, events, started: started.promise, finishPrepare: () => prepare.resolve() };
}

function activatedRecord(id: string): WorkspaceRecord {
  const at = Date.parse('2026-01-01T00:00:00.000Z');
  return {
    id,
    kind: 'worktree',
    path: '/repo/task',
    parentId: 'repo',
    origin: 'registered',
    gitAdminName: null,
    observedStatus: 'present',
    creation: null,
    lastCreateOutcome: { status: 'succeeded', at },
    lastRemovalAttempt: null,
    lifecycle: null,
    git: null,
    lastActivatedAt: at,
    createdAt: at,
    updatedAt: at,
    lastObservedAt: at,
    config: null,
    runtime: null,
  };
}

describe('TaskService host activation', () => {
  let host: ReturnType<typeof createPreparingHost>;

  beforeEach(() => {
    vi.useFakeTimers();
    host = createPreparingHost();
  });

  afterEach(async () => {
    await host.wire.dispose();
    vi.useRealTimers();
  });

  it('waits for a prepare script that outlasts the default call deadline', async () => {
    const fixture = makeLifecycleService({ workspaceRegistry: host.wire.client });
    let settled = false;
    const activation = fixture.service.provisionWorkspace('task-1').finally(() => {
      settled = true;
    });
    await host.started;

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(settled).toBe(false);

    host.finishPrepare();
    expect((await activation).success).toBe(true);
  });

  it('still fails the activation when the host connection drops', async () => {
    const fixture = makeLifecycleService({ workspaceRegistry: host.wire.client });
    const activation = fixture.service.provisionWorkspace('task-1');
    await host.started;

    host.wire.pair.disconnect();

    await expect(activation).rejects.toThrow('Wire transport disconnected');
  });

  it('releases the workspace once the provision is cancelled, while the host finishes prepare', async () => {
    const fixture = makeLifecycleService({ workspaceRegistry: host.wire.client });
    const controller = new AbortController();
    const activation = fixture.service.provisionWorkspace('task-1', controller.signal);
    await host.started;

    controller.abort();
    expect(await activation).toMatchObject({ success: false, error: { type: 'cancelled' } });

    // The desktop no longer holds the workspace: archive starts its teardown right away.
    let archived = false;
    const archive = fixture.sessions
      .teardownTask('task-1', 'archive', 'workspace-1')
      .finally(() => {
        archived = true;
      });
    await vi.waitFor(() => expect(fixture.deactivateParticipants).toHaveBeenCalledOnce());
    // The host deactivates only after prepare, under its per-workspace claim.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(archived).toBe(false);
    expect(host.events).toEqual([]);

    host.finishPrepare();
    expect(await archive).toEqual(ok());
    expect(host.events).toEqual(['host:prepared', 'host:deactivated']);
  });
});

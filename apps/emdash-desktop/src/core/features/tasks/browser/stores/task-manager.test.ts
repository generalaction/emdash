import { err, ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { toast } from '@emdash/ui/react/primitives';
import { LiveJobFailedError } from '@emdash/wire/live';
import { cell } from '@emdash/wire/state';
import { expose } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openFileStore } from '@core/features/editor/api/browser/open-file-store/open-file-store';
import type {
  ProjectHostAccess,
  ProjectHostAccessState,
} from '@core/features/projects/api/browser/stores/project-context';
import { projectViewDef } from '@core/features/projects/contributions/views';
import { getTaskPrAssociationStore } from '@core/features/source-control/api/browser/stores/task-source-control-selectors';
import { tasksWireContract } from '@core/features/tasks/api';
import {
  TaskManagerStore,
  wireErrorToWorkspaceError,
} from '@core/features/tasks/api/browser/stores/task-manager';
import { createUnprovisionedTask } from '@core/features/tasks/api/browser/stores/task-store';
import { makeTask } from '@core/features/tasks/api/browser/testing';
import type {
  CreateTaskParams,
  Task,
  TaskListData,
  TaskStatsData,
} from '@core/primitives/tasks/api';

const mocks = vi.hoisted(() => ({
  archiveMutation: vi.fn(),
  createTask: vi.fn(),
  deleteTasks: vi.fn(),
  getProjectManagerStore: vi.fn(),
  getProjectStore: vi.fn(),
  invalidateSubject: vi.fn(),
  navigate: vi.fn(),
  restoreMutation: vi.fn(),
}));

let taskListState: ReturnType<typeof cell<TaskListData>>;
let taskStatsState: ReturnType<typeof cell<TaskStatsData>>;
let wire: ReturnType<typeof createTaskWire> | undefined;
let hostState: ProjectHostAccessState;

vi.mock('@core/manifests/browser/task-persistent-stores', async () => {
  const { sourceControlPersistentTaskStoreContributions } =
    await import('@core/features/source-control/contributions/browser/task-stores');
  return {
    taskPersistentStoreContributions: sourceControlPersistentTaskStoreContributions.filter(
      (contribution) => contribution.token.id === 'source-control.task-pr-association'
    ),
  };
});

vi.mock('@core/manifests/browser/task-scoped-stores', () => ({
  taskStoreContributions: [],
}));

vi.mock('@core/features/tasks/api/browser/client', () => ({
  getTasksWireClient: async () => wire!.client,
}));

vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({
    currentRef: {
      viewId: 'task',
      params: { projectId: 'project-1', taskId: 'task-1' },
    },
    invalidateSubject: mocks.invalidateSubject,
    navigate: mocks.navigate,
  }),
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectManagerStore: mocks.getProjectManagerStore,
  getProjectStore: mocks.getProjectStore,
  getProjectSshConnectionId: vi.fn(),
  projectData: (store: { data?: unknown } | undefined) => store?.data ?? null,
}));

vi.mock('@emdash/ui/react/primitives', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

function makeTaskManager(): TaskManagerStore {
  const host = {
    get state() {
      return hostState;
    },
    get liveAction() {
      return hostState.kind === 'ready'
        ? ({ kind: 'enabled' } as const)
        : ({ kind: 'disabled', state: hostState } as const);
    },
    observe<T>(
      observation: { kind: 'never-observed' } | { kind: 'observed'; value: T; observedAt: number }
    ) {
      if (observation.kind === 'never-observed') return { kind: 'unavailable' } as const;
      return hostState.kind === 'ready'
        ? ({ kind: 'fresh', value: observation.value, observedAt: observation.observedAt } as const)
        : ({
            kind: 'stale',
            value: observation.value,
            observedAt: observation.observedAt,
          } as const);
    },
    requireLive: () =>
      hostState.kind === 'ready'
        ? ok()
        : {
            success: false as const,
            error: { type: 'attachment-unavailable' as const, host: {} as never, phase: 'waiting' },
          },
    recover: vi.fn(),
  } satisfies ProjectHostAccess;
  return new TaskManagerStore(
    'project-1',
    {
      pageData: { invalidate: vi.fn() },
    } as never,
    host
  );
}

function createTaskWire() {
  const taskListProvider = expose(
    tasksWireContract.taskList,
    { list: taskListState },
    {
      mutations: {
        async archive(context) {
          mocks.archiveMutation(context.input);
          const revision = taskListState.update(
            (previous) => ({
              tasks: previous.tasks.map((task) =>
                task.id === context.input.taskId
                  ? { ...task, archivedAt: '2026-01-02T00:00:00.000Z' }
                  : task
              ),
            }),
            { mutationIds: [context.mutationId] }
          );
          await context.observed('list', revision);
          return ok<void>();
        },
        async restore(context) {
          mocks.restoreMutation(context.input);
          const revision = taskListState.update(
            (previous) => ({
              tasks: previous.tasks.map((task) =>
                task.id === context.input.taskId ? { ...task, archivedAt: undefined } : task
              ),
            }),
            { mutationIds: [context.mutationId] }
          );
          await context.observed('list', revision);
          return ok<void>();
        },
      },
    }
  );
  const taskStatsProvider = expose(tasksWireContract.taskStats, { stats: taskStatsState });
  return createTestWire(tasksWireContract, {
    createTask: mocks.createTask,
    getDeletePreflight: vi.fn(),
    deleteTasks: (input: { projectId: string; taskIds: string[]; options?: unknown }) =>
      mocks.deleteTasks(input),
    generateTaskName: vi.fn(async () => 'Task'),
    taskList: taskListProvider,
    taskStats: taskStatsProvider,
  } as never);
}

describe('TaskManagerStore lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    taskListState = cell({ tasks: [] });
    taskStatsState = cell({ byWorkspaceId: {}, observedAt: null });
    hostState = { kind: 'ready', hostGeneration: 1 };
    wire = createTaskWire();
    mocks.deleteTasks.mockResolvedValue({
      worktreeErrors: [],
      removedWorktreeTaskIds: [],
      failures: [],
    });
    mocks.getProjectManagerStore.mockReturnValue({ projects: new Map() });
  });

  afterEach(async () => {
    await wire?.dispose();
    wire = undefined;
  });

  const createParams: CreateTaskParams = {
    id: 'task-1',
    projectId: 'project-1',
    taskConfig: { version: '1', name: 'Task 1' },
    workspaceConfig: {
      version: '2',
      git: { kind: 'none' },
      workspace: { kind: 'repository-instance', workspaceId: 'workspace-1' },
    },
  };

  it('retries with the original inputs and ignores a second click while creation is pending', async () => {
    const manager = makeTaskManager();
    const params = structuredClone(createParams);
    mocks.createTask.mockResolvedValueOnce(err({ type: 'provision-failed', message: 'Host busy' }));
    await expect(manager.createTask(params)).rejects.toThrow('Host busy');
    expect(manager.canRetryFailedCreate(params.id)).toBe(true);
    expect(manager.tasks.get(params.id)?.phase).toBe('create-error');
    params.taskConfig.name = 'Changed after submission';

    const pending = deferred<void>();
    mocks.createTask.mockImplementationOnce(async () => {
      await pending.promise;
      return ok({ task: makeTask() });
    });
    const provision = vi.spyOn(manager, 'provisionTask').mockResolvedValue({
      kind: 'active',
      disposition: 'activated',
    });
    const retry = manager.retryFailedCreate(params.id);
    await manager.retryFailedCreate(params.id);
    manager.dismissFailedCreate(params.id);
    expect(manager.tasks.get(params.id)?.phase).toBe('creating');
    pending.resolve();
    await retry;

    expect(mocks.createTask.mock.calls.map(([params]) => params)).toEqual([
      createParams,
      createParams,
    ]);
    expect(provision).toHaveBeenCalledExactlyOnceWith(params.id);
    expect(manager.canRetryFailedCreate(params.id)).toBe(false);
    manager.dispose();
  });

  it('dismisses the failed row and leaves its task view without deleting a server task', async () => {
    const manager = makeTaskManager();
    mocks.createTask.mockRejectedValueOnce(new Error('Request failed'));
    await expect(manager.createTask(createParams)).rejects.toThrow('Request failed');
    const row = manager.tasks.get(createParams.id);
    expect(row).toBeDefined();
    const dispose = vi.spyOn(row!, 'dispose');

    manager.dismissFailedCreate(createParams.id);
    await manager.retryFailedCreate(createParams.id);

    expect(dispose).toHaveBeenCalledOnce();
    expect(manager.tasks.has(createParams.id)).toBe(false);
    expect(mocks.createTask).toHaveBeenCalledOnce();
    expect(mocks.deleteTasks).not.toHaveBeenCalled();
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(
      projectViewDef({ projectId: 'project-1' })
    );
    expect(mocks.invalidateSubject).toHaveBeenCalledOnce();
    manager.dispose();
  });

  it('archives without owning conversation, terminal, or workspace stores', async () => {
    const manager = makeTaskManager();
    const task = makeTask();
    taskListState.set({ tasks: [{ ...task, workspaceId: undefined }] });
    const store = createUnprovisionedTask(task);
    store.transitionToProvisioned(task, '/tmp/workspace-1', 'workspace-1');
    manager.tasks.set(task.id, store);

    await manager.archiveTask(task.id);

    expect(mocks.archiveMutation).toHaveBeenCalledWith({ taskId: 'task-1' });
    expect(store.state).toBe('unprovisioned');
    expect(store.workspaceId).toBeNull();
    expect(mocks.navigate).toHaveBeenCalledWith(projectViewDef({ projectId: 'project-1' }));
    manager.dispose();
  });

  it('deletes tasks through the operation result without event confirmations', async () => {
    const manager = makeTaskManager();
    runInAction(() => {
      manager.tasks.set('task-1', createUnprovisionedTask(makeTask()));
    });

    await manager.deleteTasks(['task-1']);

    expect(mocks.deleteTasks).toHaveBeenCalledWith({
      projectId: 'project-1',
      taskIds: ['task-1'],
      options: undefined,
    });
    expect(manager.tasks.has('task-1')).toBe(false);
    manager.dispose();
  });

  it.each([
    ['drops', ['task-1']],
    ['keeps', []],
  ])(
    '%s unsaved buffers of a deleted task by whether its worktree was removed: %j',
    async (_verb, removedWorktreeTaskIds) => {
      const manager = makeTaskManager();
      mocks.deleteTasks.mockResolvedValueOnce({
        worktreeErrors: [],
        removedWorktreeTaskIds,
        failures: [],
      });
      const discardUnder = vi.spyOn(openFileStore, 'discardUnder').mockImplementation(() => {});
      const store = createUnprovisionedTask(makeTask());
      store.transitionToProvisioned(makeTask(), '/tmp/workspace-1', 'workspace-1');
      runInAction(() => {
        manager.tasks.set('task-1', store);
      });

      await manager.deleteTasks(['task-1']);

      if (removedWorktreeTaskIds.length === 0) {
        expect(discardUnder).not.toHaveBeenCalled();
      } else {
        expect(discardUnder).toHaveBeenCalledOnce();
        expect(discardUnder.mock.calls[0][0].path.segments).toEqual(['tmp', 'workspace-1']);
      }
      discardUnder.mockRestore();
      manager.dispose();
    }
  );

  it('shows a worktree the host kept and does not restore the deleted task', async () => {
    const manager = makeTaskManager();
    mocks.deleteTasks.mockResolvedValueOnce({
      worktreeErrors: ['worktree stayed'],
      removedWorktreeTaskIds: [],
      failures: [],
    });
    runInAction(() => {
      manager.tasks.set('task-1', createUnprovisionedTask(makeTask()));
    });

    await manager.deleteTasks(['task-1']);

    expect(manager.tasks.has('task-1')).toBe(false);
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith('Worktree not removed', {
      description: 'worktree stayed',
    });
    manager.dispose();
  });

  it('failed bulk delete restores only failed tasks', async () => {
    const manager = makeTaskManager();
    const deleted = createUnprovisionedTask(makeTask());
    const failed = createUnprovisionedTask({ ...makeTask(), id: 'task-2' });
    const disposeDeleted = vi.spyOn(deleted, 'dispose');
    const disposeFailed = vi.spyOn(failed, 'dispose');
    mocks.deleteTasks.mockResolvedValueOnce({
      worktreeErrors: [],
      removedWorktreeTaskIds: ['task-1'],
      failures: [{ taskId: 'task-2', message: 'Project is being deleted.' }],
    });
    runInAction(() => {
      manager.tasks.set('task-1', deleted);
      manager.tasks.set('task-2', failed);
    });

    await expect(manager.deleteTasks(['task-1', 'task-2'])).rejects.toThrow(
      'Project is being deleted.'
    );

    expect(manager.tasks.has('task-1')).toBe(false);
    expect(disposeDeleted).toHaveBeenCalledOnce();
    expect(manager.tasks.get('task-2')).toBe(failed);
    expect(disposeFailed).not.toHaveBeenCalled();
    expect(vi.mocked(toast.error)).toHaveBeenCalledExactlyOnceWith('Could not delete task', {
      description: 'Project is being deleted.',
    });
    manager.dispose();
  });

  it('rolls back failed deletes without disposing the restored task store', async () => {
    const manager = makeTaskManager();
    const store = createUnprovisionedTask(makeTask());
    const dispose = vi.spyOn(store, 'dispose');
    mocks.deleteTasks.mockRejectedValueOnce(new Error('delete failed'));
    runInAction(() => {
      manager.tasks.set('task-1', store);
    });

    await expect(manager.deleteTasks(['task-1'])).rejects.toThrow('delete failed');

    expect(manager.tasks.get('task-1')).toBe(store);
    expect(dispose).not.toHaveBeenCalled();
    manager.dispose();
  });

  it('restores an active Task from desktop session metadata without Host access', async () => {
    const manager = makeTaskManager();
    const task = makeTask();
    taskListState.set({
      tasks: [
        {
          ...task,
          activeWorkspace: {
            workspaceId: 'workspace-1',
            path: '/tmp/workspace-1',
            sshConnectionId: 'ssh-1',
          },
        },
      ],
    });

    await manager.loadTasks();

    const store = manager.tasks.get(task.id);
    expect(store).toMatchObject({
      state: 'provisioned',
      workspaceId: 'workspace-1',
      workspacePath: '/tmp/workspace-1',
      workspaceSshConnectionId: 'ssh-1',
    });
    manager.dispose();
  });

  it('refreshes an active Task workspace binding after an SSH relink', async () => {
    const manager = makeTaskManager();
    const task = makeTask();
    taskListState.set({
      tasks: [
        {
          ...task,
          activeWorkspace: {
            workspaceId: 'workspace-1',
            path: '/tmp/workspace-1',
            sshConnectionId: 'ssh-1',
          },
        },
      ],
    });
    await manager.loadTasks();
    const store = manager.tasks.get(task.id);

    taskListState.set({
      tasks: [
        {
          ...task,
          activeWorkspace: {
            workspaceId: 'workspace-1',
            path: '/tmp/workspace-1',
            sshConnectionId: 'ssh-2',
          },
        },
      ],
    });

    await vi.waitFor(() => expect(store?.workspaceSshConnectionId).toBe('ssh-2'));
    expect(manager.tasks.get(task.id)).toBe(store);
    expect(store).toMatchObject({
      state: 'provisioned',
      workspaceId: 'workspace-1',
      workspacePath: '/tmp/workspace-1',
    });
    manager.dispose();
  });

  it('keeps observed Task stats as stale while Host access is unavailable', async () => {
    const manager = makeTaskManager();
    taskListState.set({ tasks: [makeTask()] });
    taskStatsState.set({
      byWorkspaceId: {
        'workspace-1': { linesAdded: 7, linesDeleted: 2 },
      },
      observedAt: 1_786_000_000_000,
    });
    await manager.loadTasks();
    await vi.waitFor(() => expect(manager.taskStatsObservation.kind).toBe('fresh'));
    const store = manager.tasks.get('task-1');

    hostState = {
      kind: 'degraded',
      situation: 'offline',
      recovery: 'automatic',
    };

    expect(manager.taskStatsObservation).toEqual({
      kind: 'stale',
      value: expect.objectContaining({
        byWorkspaceId: {
          'workspace-1': { linesAdded: 7, linesDeleted: 2 },
        },
      }),
      observedAt: 1_786_000_000_000,
    });
    expect(manager.tasks.get('task-1')).toBe(store);
    expect(store?.data).toMatchObject({
      workspaceGit: { linesAdded: 7, linesDeleted: 2 },
    });
    manager.dispose();
  });

  it('keeps renderer-derived PR state out of task-list payloads', async () => {
    const manager = makeTaskManager();
    const task = makeTask();
    const { prs: _prs, workspaceGit: _workspaceGit, ...taskRow } = task;
    taskListState.set({ tasks: [taskRow] });
    await manager.loadTasks();
    const store = manager.tasks.get(task.id)!;
    const association = getTaskPrAssociationStore(store);
    association.setAssociation(
      [{ url: 'https://github.com/emdash/emdash/pull/42' } as Task['prs'][number]],
      { kind: 'unknown' }
    );

    taskListState.set({ tasks: [{ ...taskRow, name: 'Task 1 renamed elsewhere' }] });

    await vi.waitFor(() => expect(store.data.name).toBe('Task 1 renamed elsewhere'));
    expect('prs' in store.data).toBe(false);
    expect(association.pullRequests).toHaveLength(1);
    manager.dispose();
  });

  it('removes the durable workspace without introducing PR state into task data', async () => {
    const manager = makeTaskManager();
    const task = makeTask();
    const { prs: _prs, workspaceGit: _workspaceGit, ...taskRow } = task;
    taskListState.set({ tasks: [taskRow] });
    await manager.loadTasks();
    const store = manager.tasks.get(task.id)!;

    const { workspaceId: _workspaceId, ...rowWithoutWorkspace } = taskRow;
    taskListState.set({ tasks: [rowWithoutWorkspace] });

    await vi.waitFor(() => expect((store.data as Task).workspaceId).toBeUndefined());
    expect('prs' in store.data).toBe(false);
    manager.dispose();
  });

  it('stops following the task list once disposed', async () => {
    const disposed = makeTaskManager();
    const open = makeTaskManager();
    await disposed.loadTasks();
    await open.loadTasks();

    disposed.dispose();
    // Scope cleanup is asynchronous.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const { prs: _prs, ...taskRow } = makeTask();
    taskListState.set({ tasks: [taskRow] });

    await vi.waitFor(() => expect(open.tasks.has('task-1')).toBe(true));
    expect(disposed.tasks.size).toBe(0);
    open.dispose();
  });

  it('reports never-observed Task stats as unavailable', async () => {
    const manager = makeTaskManager();
    taskListState.set({ tasks: [makeTask()] });
    taskStatsState.set({ byWorkspaceId: {}, observedAt: null });

    await manager.loadTasks();

    expect(manager.taskStatsObservation).toEqual({ kind: 'unavailable' });
    manager.dispose();
  });

  it('does not provision a Task while live Project access is unavailable', async () => {
    const manager = makeTaskManager();
    const task = createUnprovisionedTask(makeTask());
    manager.tasks.set('task-1', task);
    hostState = {
      kind: 'degraded',
      situation: 'offline',
      recovery: 'automatic',
    };

    await expect(manager.provisionTask('task-1')).resolves.toEqual({
      kind: 'deferred',
      reason: 'host-unavailable',
    });

    expect(task).toMatchObject({ state: 'unprovisioned', phase: 'idle' });
    manager.dispose();
  });

  it('reports a Task without a workspace record as a failed provision', async () => {
    const manager = makeTaskManager();
    const { prs: _prs, workspaceId: _workspaceId, ...taskRow } = makeTask();
    taskListState.set({ tasks: [taskRow] });
    const message = 'This task does not have a workspace record and cannot be opened.';

    await expect(manager.provisionTask('task-1')).resolves.toEqual({ kind: 'failed', message });

    expect(manager.tasks.get('task-1')).toMatchObject({
      state: 'unprovisioned',
      phase: 'provision-error',
      errorMessage: message,
    });
    manager.dispose();
  });

  it('archives an active Task even when script and session cleanup cannot reach the host', async () => {
    const manager = makeTaskManager();
    const task = makeTask();
    taskListState.set({ tasks: [task] });
    const store = createUnprovisionedTask(task);
    store.transitionToProvisioned(task, '/tmp/workspace-1', 'workspace-1');
    manager.tasks.set(task.id, store);
    hostState = {
      kind: 'degraded',
      situation: 'offline',
      recovery: 'automatic',
    };

    await manager.archiveTask(task.id);

    expect(store.state).toBe('unprovisioned');
    expect(mocks.archiveMutation).toHaveBeenCalledWith({ taskId: task.id });
    manager.dispose();
  });

  it('restores operational stores before a restored Task can be opened', async () => {
    const manager = makeTaskManager();
    const task = makeTask();
    taskListState.set({ tasks: [task] });
    await manager.loadTasks();
    const store = manager.tasks.get(task.id)!;
    const restoreOperationalStores = vi.spyOn(store, 'restoreOperationalStores');

    await manager.archiveTask(task.id);
    await manager.restoreTask(task.id);

    expect(mocks.restoreMutation).toHaveBeenCalledWith({ taskId: task.id });
    expect(restoreOperationalStores).toHaveBeenCalledOnce();
    await expect(store.ready()).resolves.toBeUndefined();
    manager.dispose();
  });
});

describe('workspace provision errors', () => {
  it('unwraps the typed failure carried by a live job', () => {
    expect(
      wireErrorToWorkspaceError(
        new LiveJobFailedError({
          type: 'setup-failed',
          message: 'Path must be POSIX absolute',
        })
      )
    ).toEqual({
      type: 'setup-failed',
      message: 'Path must be POSIX absolute',
    });
  });
});

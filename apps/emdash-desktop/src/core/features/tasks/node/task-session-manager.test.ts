import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskProvider } from '@core/features/projects/api/node/project-provider';
import {
  executeTeardown,
  TaskSessionManager,
} from '@core/features/tasks/api/node/task-session-manager';
import { tasks } from '@core/services/app-db/node/schema';

const deactivateParticipants = vi.hoisted(() => vi.fn());
const hostDeactivate = vi.hoisted(() => vi.fn(async () => ({ success: true as const })));
/** What a query of the tasks answers with: the other active tasks on the workspace. */
const otherActiveTasks = vi.hoisted(() => ({ rows: [] as { id: string }[] }));

const dependencies = {
  // A task without conversations or terminals: there are no sessions to end by identity.
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => (table === tasks ? otherActiveTasks.rows : []),
      }),
    }),
  } as never,
  deactivateWorkspaceParticipants: deactivateParticipants,
  workspaceIdentity: {
    resolve: vi.fn(async () => ({
      workspaceId: 'workspace-1',
      projectId: 'project-1',
      host: LOCAL_HOST_REF,
      path: '/repo/task',
    })),
  },
  runtimes: {
    client: vi.fn(async () => ({
      success: true as const,
      data: { workspaceRegistry: { deactivateWorkspace: hostDeactivate } },
    })),
  },
} as never;

function makeTask(taskId = 'task-1') {
  const conversations = { detachAll: vi.fn(), destroyAll: vi.fn() };
  const task = { taskId, conversations } as unknown as TaskProvider;
  return { task, conversations };
}

describe('executeTeardown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    otherActiveTasks.rows = [];
  });

  it('detaches sessions without submitting a workspace lifecycle operation', async () => {
    const { task, conversations } = makeTask();
    await executeTeardown(task, 'detach');

    expect(conversations.detachAll).toHaveBeenCalledOnce();
    expect(conversations.destroyAll).not.toHaveBeenCalled();
    expect(deactivateParticipants).not.toHaveBeenCalled();
  });

  it('terminates sessions without deactivating desktop participants', async () => {
    const { task, conversations } = makeTask();
    await executeTeardown(task, 'terminate');

    expect(conversations.destroyAll).toHaveBeenCalledOnce();
    expect(deactivateParticipants).not.toHaveBeenCalled();
  });

  it('reaps archive sessions while keeping workspace lifecycle out of the session plane', async () => {
    const { task, conversations } = makeTask();
    await executeTeardown(task, 'archive');

    expect(conversations.destroyAll).toHaveBeenCalledOnce();
    expect(deactivateParticipants).not.toHaveBeenCalled();
  });

  it('deactivates workspace participants only after the final shared task stops', async () => {
    const first = makeTask('task-1');
    const second = makeTask('task-2');
    const manager = new TaskSessionManager(dependencies);
    for (const task of [first.task, second.task]) {
      await manager.registerTask(
        task.taskId,
        {
          taskProvider: task,
          persistData: { workspaceId: 'workspace-1' },
        },
        'project-1'
      );
    }

    await Promise.all([manager.teardownTask('task-1'), manager.teardownTask('task-2')]);
    expect(deactivateParticipants).toHaveBeenCalledOnce();
    expect(hostDeactivate).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'workspace-1' });
  });

  it('announces a registered task with its project', async () => {
    const { task } = makeTask();
    const manager = new TaskSessionManager(dependencies);
    const provisioned = vi.fn();
    manager.hooks.on('task:provisioned', provisioned);

    await manager.registerTask(
      task.taskId,
      { taskProvider: task, persistData: { workspaceId: 'workspace-1' } },
      'project-1'
    );

    await vi.waitFor(() =>
      expect(provisioned).toHaveBeenCalledExactlyOnceWith({
        projectId: 'project-1',
        taskId: 'task-1',
      })
    );
  });

  it('leaves the workspace active on the host when detaching', async () => {
    const { task } = makeTask();
    const manager = new TaskSessionManager(dependencies);
    await manager.registerTask(
      task.taskId,
      { taskProvider: task, persistData: { workspaceId: 'workspace-1' } },
      'project-1'
    );

    await manager.teardownTask('task-1', 'detach');
    expect(deactivateParticipants).toHaveBeenCalledOnce();
    expect(hostDeactivate).not.toHaveBeenCalled();
  });

  it('deactivates on the host for archive teardown', async () => {
    const { task } = makeTask();
    const manager = new TaskSessionManager(dependencies);
    await manager.registerTask(
      task.taskId,
      { taskProvider: task, persistData: { workspaceId: 'workspace-1' } },
      'project-1'
    );

    await manager.teardownTask('task-1', 'archive');
    expect(hostDeactivate).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'workspace-1' });
  });

  it('archives an unmounted task using its persisted workspace identity', async () => {
    const manager = new TaskSessionManager(dependencies);
    expect(await manager.teardownTask('task-1', 'archive', 'workspace-1')).toMatchObject({
      success: true,
    });
    expect(hostDeactivate).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'workspace-1' });
  });

  it('does not deactivate a shared workspace while another task is mounted', async () => {
    const manager = new TaskSessionManager(dependencies);
    const { task } = makeTask('task-2');
    await manager.registerTask(
      'task-2',
      { taskProvider: task, persistData: { workspaceId: 'workspace-1' } },
      'project-1'
    );
    await manager.teardownTask('task-1', 'archive', 'workspace-1');
    expect(hostDeactivate).not.toHaveBeenCalled();
  });

  it.each(['archive', 'terminate'] as const)(
    'does not deactivate a shared workspace on %s while another task that is not mounted is active',
    async (mode) => {
      otherActiveTasks.rows = [{ id: 'task-2' }];
      const manager = new TaskSessionManager(dependencies);
      const { task, conversations } = makeTask();
      await manager.registerTask(
        task.taskId,
        { taskProvider: task, persistData: { workspaceId: 'workspace-1' } },
        'project-1'
      );

      expect(await manager.teardownTask('task-1', mode)).toMatchObject({ success: true });
      expect(await manager.teardownTask('task-3', mode, 'workspace-1')).toMatchObject({
        success: true,
      });

      expect(conversations.destroyAll).toHaveBeenCalledOnce();
      expect(hostDeactivate).not.toHaveBeenCalled();
    }
  );

  it('deactivates a shared workspace once the other task has been terminated too', async () => {
    const manager = new TaskSessionManager(dependencies);

    otherActiveTasks.rows = [{ id: 'task-2' }];
    await manager.teardownTask('task-1', 'terminate', 'workspace-1');
    expect(hostDeactivate).not.toHaveBeenCalled();

    otherActiveTasks.rows = [{ id: 'task-1' }];
    await manager.teardownTask('task-2', 'terminate', 'workspace-1');
    expect(hostDeactivate).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'workspace-1' });
  });

  it('completes archive when the host cannot be reached', async () => {
    hostDeactivate.mockRejectedValueOnce(new Error('Host disconnected'));
    const manager = new TaskSessionManager(dependencies);
    expect(await manager.teardownTask('task-1', 'archive', 'workspace-1')).toMatchObject({
      success: true,
    });
    expect(hostDeactivate).toHaveBeenCalledOnce();
  });
});

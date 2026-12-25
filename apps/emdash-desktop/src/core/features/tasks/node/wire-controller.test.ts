import { err, ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { waitFor } from '@emdash/shared/testing';
import { observe, peek, remote } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { describe, expect, it, vi } from 'vitest';
import { tasksWireContract } from '@core/features/tasks/api';
import { makeTask } from '@core/features/tasks/api/browser/testing';
import { createTasksWireController } from './wire-controller';

async function openTaskList(service: Record<string, unknown>) {
  let loads = 0;
  // Every load differs, so every refresh publishes the list again.
  const load = vi.fn(async () => {
    const { prs: _prs, ...task } = makeTask({ name: `Load ${++loads}` });
    return { tasks: [task] };
  });
  const controller = createTasksWireController({
    db: {} as never,
    service: service as never,
    taskList: { load },
    telemetry: { capture: vi.fn() } as never,
  });
  const wire = createTestWire(tasksWireContract, controller.impl);
  const scope = createScope({ label: 'tasks-wire-controller-test' });
  const taskList = remote(tasksWireContract.taskList, wire.client.taskList, { scope });
  const { states, mutations } = taskList({ projectId: 'project-1' });
  const acknowledged: string[] = [];
  observe(states.list, (current) => acknowledged.push(...(current.mutationIds ?? [])), { scope });
  await waitFor(() => peek(states.list) !== undefined);
  return {
    load,
    client: wire.client,
    mutations,
    acknowledged,
    async dispose() {
      await scope.dispose();
      await wire.dispose();
      await controller.dispose();
    },
  };
}

type Mutations = Awaited<ReturnType<typeof openTaskList>>['mutations'];

describe('Tasks Wire controller', () => {
  it.each<[string, string, (mutations: Mutations) => Promise<unknown>]>([
    [
      'rename',
      'renameTask',
      (m) => m.rename({ taskId: 'task-1', newName: 'New' }, { mutationId: 'mutation-1' }),
    ],
    [
      'setPinned',
      'setTaskPinned',
      (m) => m.setPinned({ taskId: 'task-1', isPinned: true }, { mutationId: 'mutation-1' }),
    ],
    [
      'setLinkedIssue',
      'updateLinkedIssue',
      (m) => m.setLinkedIssue({ taskId: 'task-1' }, { mutationId: 'mutation-1' }),
    ],
    [
      'convertAutomation',
      'convertAutomationTask',
      (m) => m.convertAutomation({ taskId: 'task-1' }, { mutationId: 'mutation-1' }),
    ],
    [
      'archive',
      'archiveTask',
      (m) => m.archive({ taskId: 'task-1' }, { mutationId: 'mutation-1' }),
    ],
    [
      'restore',
      'restoreTask',
      (m) => m.restore({ taskId: 'task-1' }, { mutationId: 'mutation-1' }),
    ],
  ])('%s refreshes the list with its mutation id', async (_name, method, mutate) => {
    const operation = vi.fn(async () =>
      method === 'renameTask' ? ok({ task: makeTask() }) : null
    );
    const list = await openTaskList({ [method]: operation });
    try {
      expect(list.load).toHaveBeenCalledOnce();

      await mutate(list.mutations);

      expect(operation).toHaveBeenCalledOnce();
      expect(list.load).toHaveBeenCalledTimes(2);
      await waitFor(() => list.acknowledged.includes('mutation-1'));
    } finally {
      await list.dispose();
    }
  });

  it('does not refresh the list when a rename fails', async () => {
    const error = { type: 'task-not-found', taskId: 'task-1' };
    const list = await openTaskList({ renameTask: async () => err(error) });
    try {
      const { result } = await list.mutations.rename({ taskId: 'task-1', newName: 'New' });

      expect(result).toEqual(err(error));
      expect(list.load).toHaveBeenCalledOnce();
    } finally {
      await list.dispose();
    }
  });

  it('passes procedure inputs to the task service', async () => {
    const deleted = { worktreeErrors: [], removedWorktreeTaskIds: ['task-1'], failures: [] };
    const service = {
      createTask: vi.fn(async () => ok({ task: makeTask() })),
      getDeletePreflight: vi.fn(async () => ({ tasks: [] })),
      deleteTasks: vi.fn(async () => deleted),
    };
    const list = await openTaskList(service);
    try {
      const params = { id: 'task-1', projectId: 'project-1' } as never;
      await list.client.createTask(params);
      await list.client.getDeletePreflight({ projectId: 'project-1', taskIds: ['task-1'] });
      const options = { deleteWorktree: true };
      await expect(
        list.client.deleteTasks({ projectId: 'project-1', taskIds: ['task-1'], options })
      ).resolves.toEqual(deleted);

      expect(service.createTask).toHaveBeenCalledExactlyOnceWith(params);
      expect(service.getDeletePreflight).toHaveBeenCalledExactlyOnceWith(['task-1']);
      expect(service.deleteTasks).toHaveBeenCalledExactlyOnceWith('project-1', ['task-1'], options);
    } finally {
      await list.dispose();
    }
  });
});

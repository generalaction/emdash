import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteSelectedTasks } from '@core/features/tasks/api/browser/delete-selected-tasks';

const mocks = vi.hoisted(() => ({
  tasks: new Map<string, { data: { id: string; name: string } }>(),
  deleteTasks: vi.fn(),
  selectedIds: new Set<string>(),
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectViewStore: () => ({
    taskView: {
      get visibleSelectedIds() {
        return [...mocks.selectedIds];
      },
      selectAll: (ids: string[]) => {
        mocks.selectedIds = new Set(ids);
      },
      clear: () => {
        mocks.selectedIds = new Set();
      },
    },
  }),
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskManagerStore: () => ({ tasks: mocks.tasks, deleteTasks: mocks.deleteTasks }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  openModal: async () => ({
    success: true,
    data: { deleteWorktree: true, deleteBranch: false, deleteConversations: true },
  }),
}));

describe('deleteSelectedTasks', () => {
  beforeEach(() => {
    mocks.tasks.clear();
    for (const id of ['task-1', 'task-2']) mocks.tasks.set(id, { data: { id, name: id } });
    mocks.selectedIds = new Set(['task-1', 'task-2']);
  });

  it('keeps only the tasks that were not deleted selected', async () => {
    mocks.deleteTasks.mockImplementationOnce(async () => {
      mocks.tasks.delete('task-1');
      throw new Error('Project is being deleted.');
    });

    await expect(deleteSelectedTasks('project-1')).rejects.toThrow('Project is being deleted.');
    expect([...mocks.selectedIds]).toEqual(['task-2']);
  });

  it('clears the selection when every task was deleted', async () => {
    mocks.deleteTasks.mockImplementationOnce(async () => mocks.tasks.clear());

    await deleteSelectedTasks('project-1');
    expect(mocks.selectedIds.size).toBe(0);
  });
});

import { deferred } from '@emdash/shared/testing';
import { observable, runInAction } from 'mobx';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectViewStore } from '@core/features/projects/browser/stores/project-view';
import type { ProjectViewState } from '@core/features/projects/contributions/mementos';
import { deleteSelectedTasks } from '@core/features/tasks/api/browser/delete-selected-tasks';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import '@emdash/ui/style.css';

type FakeTask = {
  state: string;
  data: Record<string, unknown> & { id: string; archivedAt?: string };
};

const mocks = vi.hoisted(() => ({
  taskView: undefined as unknown,
  manager: {
    tasks: new Map<string, unknown>(),
    archiveTask: vi.fn<(id: string) => Promise<void>>(),
    restoreTask: vi.fn<(id: string) => Promise<void>>(),
    deleteTasks: vi.fn<(ids: string[], options: unknown) => Promise<void>>(),
  },
  openModal: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  toast: { error: mocks.toastError },
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectViewStore: () => ({ taskView: mocks.taskView }),
}));
vi.mock('@core/features/projects/contributions/browser/project-availability-ui', () => ({
  projectAvailabilityUiContribution: { getLiveActionDisabledReason: () => undefined },
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskManagerStore: () => mocks.manager,
  taskHostActionAvailability: () => ({ kind: 'enabled' }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  openModal: mocks.openModal,
  useOpenModal: () => vi.fn(),
}));
vi.mock('@core/primitives/keybindings/browser', () => ({ useSearchFocusHotkeys: () => null }));
vi.mock('@core/primitives/keybindings/browser/shortcut', () => ({ BoundShortcut: () => null }));
vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useCurrentViewParams: () => ({ params: { projectId: 'project-1' } }),
  useNavigate: () => ({ navigate: vi.fn() }),
}));
vi.mock('@core/primitives/view-scopes/react', () => ({
  useViewScope: () => ({ attachRef: () => {}, instance: undefined }),
  ViewScopeInstanceProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@core/features/conversations/api/browser/conversation-selectors', () => ({
  taskAgentStatus: () => 'idle',
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskPrAssociationStore: () => ({ pullRequests: [] }),
}));
vi.mock('./task-list-empty-state', () => ({ TaskListEmptyState: () => null }));
vi.mock('./task-row', () => ({
  TaskRow: ({ task }: { task: { data: { name: string } } }) => <span>{task.data.name}</span>,
}));

const { TaskList } = await import('./task-list');

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('TaskList selection bar', () => {
  let host: HTMLDivElement;
  let root: Root;
  let tasks: Map<string, FakeTask>;
  let taskView: ProjectViewStore['taskView'];

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.manager.archiveTask.mockResolvedValue(undefined);
    mocks.manager.restoreTask.mockResolvedValue(undefined);
    mocks.manager.deleteTasks.mockResolvedValue(undefined);
    tasks = observable.map([
      ['task-1', task('task-1')],
      ['task-2', task('task-2')],
      ['task-3', task('task-3', '2026-01-02T00:00:00.000Z')],
    ]);
    mocks.manager.tasks = tasks;
    taskView = new ProjectViewStore(viewHandle()).taskView;
    mocks.taskView = taskView;
    host = document.createElement('div');
    host.style.height = '600px';
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(<TaskList />));
    await act(async () => {
      taskView.toggle('task-1');
      taskView.toggle('task-2');
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  const click = (name: string) =>
    act(async () =>
      [...host.querySelectorAll('button')]
        .find((element) => element.textContent?.trim() === name)!
        .click()
    );

  it('ignores selected tasks hidden by the other tab', async () => {
    expect(host.textContent).toContain('2 selected');

    await click('Archived (1)');
    expect(host.textContent).not.toContain('selected');

    await act(async () => taskView.toggle('task-3'));
    expect(host.textContent).toContain('1 selected');
    await click('Restore');
    expect(mocks.manager.restoreTask.mock.calls).toEqual([['task-3']]);
  });

  it('drops a deleted task from the count and from a bulk delete', async () => {
    await act(async () => runInAction(() => tasks.delete('task-1')));
    expect(host.textContent).toContain('1 selected');

    mocks.openModal.mockResolvedValue({
      success: true,
      data: { deleteWorktree: true, deleteBranch: false, deleteConversations: false },
    });
    await click('Delete');

    expect(mocks.openModal).toHaveBeenCalledWith('deleteTaskModal', {
      projectId: 'project-1',
      tasks: [{ taskId: 'task-2', taskName: 'task-2' }],
    });
    expect(mocks.manager.deleteTasks).toHaveBeenCalledExactlyOnceWith(
      ['task-2'],
      expect.objectContaining({ deleteWorktree: true })
    );
  });

  it('deletes exactly the confirmed tasks when the selection changes meanwhile', async () => {
    const confirmation = deferred<unknown>();
    mocks.openModal.mockReturnValue(confirmation.promise);
    await click('Delete');

    await act(async () => {
      taskView.toggle('task-2');
      runInAction(() => tasks.set('task-4', task('task-4')));
      taskView.toggle('task-4');
    });
    await act(async () =>
      confirmation.resolve({
        success: true,
        data: { deleteWorktree: true, deleteBranch: false, deleteConversations: false },
      })
    );

    const confirmed = mocks.openModal.mock.calls[0]![1].tasks.map(
      (entry: { taskId: string }) => entry.taskId
    );
    expect(confirmed).toEqual(['task-1', 'task-2']);
    expect(mocks.manager.deleteTasks).toHaveBeenCalledExactlyOnceWith(
      confirmed,
      expect.objectContaining({ deleteWorktree: true })
    );
  });

  it('leaves only the failed task selected after a failed bulk delete', async () => {
    mocks.openModal.mockResolvedValue({
      success: true,
      data: { deleteWorktree: true, deleteBranch: false, deleteConversations: false },
    });
    mocks.manager.deleteTasks.mockImplementationOnce(async () => {
      runInAction(() => tasks.delete('task-1'));
      throw new Error('Project is being deleted.');
    });

    await act(async () => {
      await expect(deleteSelectedTasks('project-1')).rejects.toThrow('Project is being deleted.');
    });

    expect([...taskView.selectedIds]).toEqual(['task-2']);
    expect(host.textContent).toContain('1 selected');
  });

  it('shows a toast when bulk archive fails', async () => {
    mocks.manager.archiveTask.mockRejectedValueOnce(new Error('Host disconnected'));

    await click('Archive');

    expect(mocks.manager.archiveTask).toHaveBeenCalledTimes(2);
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith('Could not archive task', {
      description: 'Host disconnected',
    });
  });

  it('reports several failures once', async () => {
    mocks.manager.archiveTask.mockRejectedValue(new Error('Host disconnected'));

    await click('Archive');

    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith('Could not archive 2 tasks', {
      description: 'Host disconnected',
    });
  });
});

function task(id: string, archivedAt?: string): FakeTask {
  const createdAt = '2026-01-01T00:00:00.000Z';
  return {
    state: 'unprovisioned',
    data: { id, name: id, type: 'task', createdAt, updatedAt: createdAt, archivedAt },
  };
}

function viewHandle(): MementoHandle<ProjectViewState> {
  const state = observable.box<ProjectViewState>(
    { version: '1', activeView: 'tasks', taskViewTab: 'active' },
    { deep: false }
  );
  return {
    get value() {
      return state.get();
    },
    update: (next: ProjectViewState | ((current: ProjectViewState) => ProjectViewState)) =>
      runInAction(() => state.set(typeof next === 'function' ? next(state.get()) : next)),
  } as unknown as MementoHandle<ProjectViewState>;
}

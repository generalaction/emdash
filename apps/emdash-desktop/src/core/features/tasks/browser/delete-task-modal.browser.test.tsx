import { Dialog } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskDeletePreflightItem } from '@core/primitives/tasks/api';

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  dismiss: vi.fn(),
  getDeletePreflight: vi.fn(),
}));

vi.mock('@core/features/tasks/api/browser/client', () => ({
  getTasksWireClient: async () => ({ getDeletePreflight: mocks.getDeletePreflight }),
}));
vi.mock('@core/features/tasks/api/browser/hooks/useTaskSettings', () => ({
  useTaskSettings: () => ({ deleteBranchByDefault: false }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({ complete: mocks.complete, dismiss: mocks.dismiss }),
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: () => undefined },
}));
vi.mock('@core/primitives/keybindings/browser/shortcut', () => ({ BoundShortcut: () => null }));

import { DeleteTaskModal } from './delete-task-modal';

const item = (overrides: Partial<TaskDeletePreflightItem> = {}): TaskDeletePreflightItem => ({
  taskId: 'task-1',
  hasWorktree: true,
  hasUncommittedChanges: false,
  hasDeletableBranch: false,
  hostReachable: true,
  ...overrides,
});
const oneTask = [{ taskId: 'task-1', taskName: 'Task 1' }];

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('DeleteTaskModal', () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.resetAllMocks();
    // Default options, like the app's client.
    queryClient = new QueryClient();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    host.remove();
  });

  async function render(open: boolean, tasks = oneTask) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          {open && (
            <Dialog.Root open>
              <Dialog.Content>
                <DeleteTaskModal projectId="project-1" tasks={tasks} />
              </Dialog.Content>
            </Dialog.Root>
          )}
        </QueryClientProvider>
      );
    });
  }

  const text = () => document.body.textContent ?? '';
  const button = (label: string) =>
    Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(label)
    );
  const checkbox = (label: string) =>
    Array.from(document.body.querySelectorAll('label'))
      .find((l) => l.textContent?.includes(label))!
      .querySelector<HTMLElement>('[role="checkbox"]')!;
  const waitForText = (value: string) =>
    act(async () => vi.waitFor(() => expect(text()).toContain(value)));

  it('reopening refetches preflight', async () => {
    mocks.getDeletePreflight.mockResolvedValueOnce({ tasks: [item()] });
    await render(true);
    await waitForText('Delete worktree');
    expect(text()).not.toContain('uncommitted changes');
    await render(false);

    let resolve!: (value: { tasks: TaskDeletePreflightItem[] }) => void;
    mocks.getDeletePreflight.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    await render(true);

    // The earlier clean answer must not be shown or confirmable while the new one loads.
    expect(button('Loading...')?.disabled).toBe(true);
    expect(text()).not.toContain('Delete worktree');

    await act(async () => resolve({ tasks: [item({ hasUncommittedChanges: true })] }));
    await waitForText('"Task 1" has uncommitted changes that will be lost.');
    expect(mocks.getDeletePreflight).toHaveBeenCalledTimes(2);
  });

  it('warns when it is unknown whether there are uncommitted changes', async () => {
    mocks.getDeletePreflight.mockResolvedValue({ tasks: [item({ hasUncommittedChanges: null })] });
    await render(true);
    await waitForText('Delete worktree');

    expect(text()).toContain('Could not check "Task 1" for uncommitted changes.');
  });

  it('names dirty and unknown tasks separately in a bulk delete', async () => {
    mocks.getDeletePreflight.mockResolvedValue({
      tasks: [
        item({ hasUncommittedChanges: true }),
        item({ taskId: 'task-2', hasUncommittedChanges: null }),
        item({ taskId: 'task-3' }),
      ],
    });
    await render(true, [
      ...oneTask,
      { taskId: 'task-2', taskName: 'Task 2' },
      { taskId: 'task-3', taskName: 'Task 3' },
    ]);
    await waitForText('Delete worktrees');

    expect(text()).toContain('1 task has uncommitted changes that will be lost: "Task 1"');
    expect(text()).toContain('Could not check 1 task for uncommitted changes.');
    expect(text()).toContain('will be lost: "Task 2"');
    expect(text()).not.toContain('"Task 3"');
  });

  it('preflight failure shows error and retry', async () => {
    mocks.getDeletePreflight.mockRejectedValueOnce(new Error('wire down'));
    await render(true);
    await waitForText('any worktree will be kept');
    expect(text()).not.toContain('Delete worktree');

    mocks.getDeletePreflight.mockResolvedValueOnce({
      tasks: [item({ hasUncommittedChanges: true })],
    });
    await act(async () => button('Retry')!.click());
    await waitForText('"Task 1" has uncommitted changes that will be lost.');
    expect(text()).not.toContain('any worktree will be kept');
  });

  it('deleting after a preflight failure keeps the worktree and branch', async () => {
    mocks.getDeletePreflight.mockRejectedValueOnce(new Error('wire down'));
    await render(true);
    await waitForText('any worktree will be kept');
    await act(async () => button('Delete')!.click());

    expect(mocks.complete).toHaveBeenCalledWith({
      deleteWorktree: false,
      deleteBranch: false,
      deleteConversations: true,
    });
  });

  it('shows the commit-loss warning only while the branch will be deleted', async () => {
    mocks.getDeletePreflight.mockResolvedValue({
      tasks: [item({ hasDeletableBranch: true })],
      branchLoss: { commits: 3, taskIds: ['task-1'] },
    });
    await render(true);
    await waitForText('Delete branch');
    const warning = 'Deleting the branch loses them.';
    expect(text()).not.toContain(warning);

    await act(async () => checkbox('Delete branch').click());
    expect(text()).toContain(warning);

    await act(async () => checkbox('Delete branch').click());
    expect(text()).not.toContain(warning);

    await act(async () => checkbox('Delete branch').click());
    await act(async () => checkbox('Delete worktree').click());
    expect(text()).not.toContain(warning);
  });
});

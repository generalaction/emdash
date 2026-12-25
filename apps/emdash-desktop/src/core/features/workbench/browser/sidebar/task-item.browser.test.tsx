import type * as primitives from '@emdash/ui/react/primitives';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ toastError: vi.fn(), archiveTask: vi.fn() }));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<typeof primitives>()),
  toast: Object.assign(vi.fn(), { error: mocks.toastError }),
}));
vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: vi.fn() }),
  useWorkspaceSlots: () => ({ currentView: 'home' }),
  useViewParams: () => undefined,
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => vi.fn() }));
vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ value: undefined }),
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskGitCheckoutStore: () => undefined,
  getTaskPrAssociationStore: () => ({ pullRequests: [] }),
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskManagerStore: () => ({ archiveTask: mocks.archiveTask }),
  getTaskStore: () => ({ state: 'unprovisioned', data: { name: 'Task 1', isPinned: false } }),
}));
vi.mock('@core/features/tasks/contributions/browser/task-git-diff-stats', () => ({
  TaskGitDiffStats: () => null,
}));
vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({
  getTaskWorkspace: () => undefined,
}));
vi.mock('@core/features/workbench/browser/sidebar/task-sidebar-agent-status', () => ({
  TaskSidebarTrailingSlot: () => null,
}));

import { SidebarTaskItem } from './task-item';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it('archive failure shows a toast', async () => {
  mocks.archiveTask.mockRejectedValueOnce(new Error('database is locked'));
  await act(async () => root.render(<SidebarTaskItem projectId="project-1" taskId="task-1" />));
  await act(async () =>
    host
      .querySelector('button[aria-label="Open task Task 1"]')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  );
  const archive = await vi.waitFor(() => {
    const found = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent?.trim() === 'Archive'
    );
    expect(found).toBeDefined();
    return found!;
  });
  await act(async () => archive.click());

  expect(mocks.archiveTask).toHaveBeenCalledWith('task-1');
  await vi.waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Could not archive task'));
});

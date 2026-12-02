import '@emdash/ui/style.css';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TaskMainPanel } from './main-panel';

const panelState = vi.hoisted(() => ({
  kind: 'create-error' as 'create-error' | 'missing',
  taskStore: { data: {} },
  manager: {
    canRetryFailedCreate: vi.fn(() => true),
    dismissFailedCreate: vi.fn(() => {
      panelState.kind = 'missing';
    }),
    retryFailedCreate: vi.fn(async () => {}),
  },
}));

vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskManagerStore: () => panelState.manager,
  getTaskStore: () => panelState.taskStore,
  taskErrorMessage: () => 'Could not create task',
  taskHostActionAvailability: () => ({ kind: 'enabled' }),
  taskViewKind: () => panelState.kind,
}));

vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project-1', taskId: 'task-1' }),
}));

vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: {
    Boundary: ({ children }: { children: ReactNode }) => <>{children}</>,
    defaultLiveActionDisabledReason: 'Project is unavailable.',
    getLiveActionDisabledReason: () => undefined,
  },
}));

vi.mock('./view/task-main-column', () => ({ TaskMainColumn: () => null }));
vi.mock('./view/task-sidebar', () => ({ TaskSidebar: () => null }));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => ({}),
}));
vi.mock('@core/features/workbench/api/browser/task-tab-registry', () => ({ taskTabView: {} }));
vi.mock('@core/features/workbench/contributions/browser/layout-provider', () => ({
  useWorkspaceLayoutContext: () => ({}),
}));
vi.mock('@core/features/workspaces/api/browser/client', () => ({
  getWorkspacesWireClient: vi.fn(),
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  panelState.kind = 'create-error';
  panelState.taskStore = { data: {} };
  panelState.manager.canRetryFailedCreate.mockReturnValue(true);
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function render() {
  await act(async () => root.render(<TaskMainPanel />));
}

it('offers Retry and Dismiss for a failed create', async () => {
  await render();

  await expect.element(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Dismiss', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  expect(panelState.manager.retryFailedCreate).toHaveBeenCalledExactlyOnceWith('task-1');

  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  expect(panelState.manager.dismissFailedCreate).toHaveBeenCalledExactlyOnceWith('task-1');
  await act(async () => root.render(<TaskMainPanel key={panelState.kind} />));
  expect(host.textContent).toContain('Workspace is missing');
  expect(host.textContent).not.toContain('Error creating task');
});

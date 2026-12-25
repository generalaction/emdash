import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { Automation } from '@core/primitives/automations/api';
import { AutomationRow } from './AutomationRow';
import { RunHistory } from './RunHistory';

const mocks = vi.hoisted(() => ({ error: null as Error | null, refresh: vi.fn() }));

vi.mock('@core/features/automations/browser/use-automations', () => ({
  useAutomationTargetAvailability: () => ({ data: { available: true } }),
  useAutomationRunHistory: () => ({
    data: [],
    isPending: false,
    isLoadingMore: false,
    hasMore: false,
    error: mocks.error,
    loadMore: vi.fn(),
    refresh: mocks.refresh,
  }),
  useAutomationRunCounts: () => ({ data: {} }),
  useLatestAutomationRun: () => ({ data: null, isPending: false, error: mocks.error }),
  useScheduledAutomationRun: () => ({ data: null, isPending: false, error: mocks.error }),
}));
vi.mock('./AutomationRunRow', () => ({ AutomationRunRow: () => null }));
vi.mock('@core/features/conversations/api/browser/conversation-selectors', () => ({
  taskAgentStatus: () => null,
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectStore: () => undefined,
  projectDisplayName: () => 'Project',
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskIdForAutomationRun: () => null,
  getTaskStore: () => undefined,
}));

const automation = {
  id: 'automation-1',
  name: 'Nightly',
  projectId: 'project-1',
  enabled: true,
} as Automation;

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  mocks.error = null;
  mocks.refresh.mockReset();
});

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

async function render(node: ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  return host;
}

it('load failure shows error and retry', async () => {
  mocks.error = new Error('Host disconnected');
  const host = await render(<RunHistory automation={automation} />);

  expect(host.textContent).toContain('Could not load runs.');
  expect(host.textContent).toContain('Host disconnected');
  expect(host.textContent).not.toContain('No runs yet.');
  await page.getByRole('button', { name: 'Retry' }).click();
  expect(mocks.refresh).toHaveBeenCalledOnce();
});

it('shows the empty state when the history loaded without runs', async () => {
  const host = await render(<RunHistory automation={automation} />);

  expect(host.textContent).toContain('No runs yet.');
});

it('the automation row says when its runs could not be loaded', async () => {
  mocks.error = new Error('Host disconnected');
  const host = await render(<AutomationRow automation={automation} />);

  expect(host.textContent).toContain('Could not load runs');
  expect(host.textContent).not.toContain('No runs');
});

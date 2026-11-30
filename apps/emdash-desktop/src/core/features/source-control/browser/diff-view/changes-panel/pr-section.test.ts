import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { log } from '@core/primitives/logging/browser/logger';
import { PullRequestsSectionBody, PullRequestsSectionHeader } from './pr-section';

const mocks = vi.hoisted(() => ({
  getLog: vi.fn(),
  resolveProvider: vi.fn(),
  refreshRepository: vi.fn(),
  repositoryUrl: null as string | null,
}));

vi.mock('@core/features/source-control/api/browser/client', () => ({
  checkoutSelector: (workspaceId: string) => ({ workspaceId }),
  getSourceControlClient: async () => ({ checkout: { getLog: mocks.getLog } }),
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@emdash/ui/react/components', () => ({
  EmptyState: ({ label, description }: { label: string; description: string }) =>
    React.createElement('div', null, `${label}: ${description}`),
}));
vi.mock('@emdash/ui/react/primitives', () => ({
  Button: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) =>
    React.createElement('button', props, children),
  SplitButton: (props: { [key: string]: unknown }) => React.createElement('button', props),
  Tooltip: {
    Root: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children),
    Trigger: ({ render }: { render?: React.ReactNode }) => render,
    Content: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children),
  },
  useToast: () => ({ toast: { error: vi.fn() } }),
}));
vi.mock('lucide-react', () => ({ Plus: () => null, RefreshCw: () => null }));
vi.mock('mobx-react-lite', () => ({ observer: <T>(component: T) => component }));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  asAvailableProject: () => ({ project: { type: 'local' } }),
  getProjectStore: () => ({}),
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => ({
    defaultBranch: { oid: 'base' },
    get pullRequestRepositoryUrl() {
      return mocks.repositoryUrl;
    },
    providerRepositoryInfo: { load: mocks.resolveProvider },
    providerRepository: { provider: 'github' },
    providerRepositoryObservation: { kind: 'available' },
  }),
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskGitCheckoutStore: () => ({ branchName: 'main' }),
}));
vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project-1', taskId: 'task-1' }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => ({
    diffView: { changesView: { expandedSections: { pullRequests: true } } },
    prStore: {
      currentPr: null,
      pullRequests: [],
      pullRequestsObservation: { kind: 'available' },
    },
  }),
  useWorkspace: () => ({
    workspaceId: 'workspace-1',
    path: '/repo',
    get: () => ({ headOid: 'head' }),
  }),
  useWorkspaceId: () => 'workspace-1',
}));
vi.mock('@core/features/source-control/contributions/browser/workspace-store-tokens', () => ({
  gitCheckoutStoreToken: Symbol('git-checkout'),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => vi.fn() }));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: () => null },
}));
vi.mock('@core/services/pull-requests/api/client', () => ({
  getPullRequestsRuntimeClient: async () => ({ refreshRepository: mocks.refreshRepository }),
}));
vi.mock('./components/changes-view-mode-toggle', () => ({
  ChangesViewModeToggle: () => null,
}));
vi.mock('./components/pr-entry/pr-entry', () => ({ PullRequestEntry: () => null }));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 43,
    getVirtualItems: () => [],
    measureElement: () => undefined,
  }),
}));
vi.mock('../pane-selectors', () => ({ activeDiffEntry: () => null }));
vi.mock('./hooks/use-prefetch-diff-models', () => ({
  usePrefetchDiffModels: () => vi.fn(),
}));
vi.mock('./components/changes-list-item', () => ({ ChangesListItem: () => null }));
vi.mock('./components/nested-changes-tree', () => ({ NestedChangesTree: () => null }));
vi.mock('./components/pr-entry/use-commit-files', () => ({ useCommitFiles: () => ({ data: [] }) }));
vi.mock('./components/section-header', () => ({
  SectionHeader: ({ actions }: { actions: React.ReactNode }) => actions,
}));
vi.mock('./hooks/use-changes-view-mode', () => ({
  useChangesViewMode: () => ({ mode: 'flat', setMode: vi.fn() }),
}));

describe('Pull requests section', () => {
  let dom: JSDOM;
  let root: Root;
  let host: HTMLDivElement;
  let queryClient: QueryClient;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = dom.window.document.getElementById('root') as HTMLDivElement;
    root = createRoot(host);
    queryClient = new QueryClient();
    mocks.repositoryUrl = null;
    mocks.getLog.mockResolvedValue({
      success: false,
      error: { type: 'git_error', message: 'Invalid git log output: malformed record' },
    });
  });

  afterEach(async () => {
    await queryClient.cancelQueries();
    await act(async () => root.unmount());
    queryClient.clear();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    dom.window.close();
  });

  it('re-resolves the route and refreshes the repository when Refresh starts with no URL', async () => {
    const repositoryUrl = 'https://gitlab.example.com/acme/repo';
    mocks.resolveProvider.mockImplementationOnce(async () => {
      mocks.repositoryUrl = repositoryUrl;
    });
    mocks.refreshRepository.mockResolvedValueOnce({ success: true });
    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(PullRequestsSectionHeader, { onSyncError: vi.fn() })
        )
      );
    });

    const refresh = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh pull requests"]'
    );
    expect(refresh).not.toBeNull();
    await act(async () => refresh?.click());
    expect(mocks.resolveProvider).toHaveBeenCalledOnce();
    expect(mocks.refreshRepository).toHaveBeenCalledExactlyOnceWith({
      repositoryUrl,
      policy: 'force',
    });
  });

  it('keeps the branch section mounted and shows the runtime error', async () => {
    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(PullRequestsSectionBody, { syncError: null })
        )
      );
    });

    await vi.waitFor(() => {
      expect(host.querySelector('[role="alert"]')?.textContent).toContain(
        'Invalid git log output: malformed record'
      );
    });
    expect(host.textContent).not.toContain('Pull requests unavailable');
    expect(log.error).toHaveBeenCalledTimes(1);
    const retry = Array.from(host.querySelectorAll('button')).find(
      (button) => button.textContent === 'Retry'
    );
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    await vi.waitFor(() => expect(mocks.getLog).toHaveBeenCalledTimes(2));
  });
});

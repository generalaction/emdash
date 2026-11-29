import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { log } from '@core/primitives/logging/browser/logger';
import { useCommits } from './components/pr-entry/use-commits';
import { PullRequestsSectionBody } from './pr-section';

const mocks = vi.hoisted(() => ({ getLog: vi.fn() }));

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
  Button: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('button', null, children),
  SplitButton: () => React.createElement('button'),
  Tooltip: {
    Root: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children),
    Trigger: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children),
    Content: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children),
  },
  useToast: () => ({ toast: { error: vi.fn() } }),
}));
vi.mock('lucide-react', () => ({ Plus: () => null, RefreshCw: () => null }));
vi.mock('mobx-react-lite', () => ({ observer: <T,>(component: T) => component }));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  asAvailableProject: () => ({ project: { type: 'local' } }),
  getProjectStore: () => ({}),
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => ({
    defaultBranch: { oid: 'base' },
    pullRequestRepositoryUrl: null,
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
  getPullRequestsRuntimeClient: async () => ({ refreshRepository: vi.fn() }),
}));
vi.mock('./components/changes-view-mode-toggle', () => ({
  ChangesViewModeToggle: () => null,
}));
vi.mock('./components/pr-entry/pr-entry', () => ({ PullRequestEntry: () => null }));
vi.mock('./components/pr-entry/commits-list', () => ({
  CommitRangeCommitsList: ({ range }: { range: { baseRefOid: string; headRefOid: string } }) => {
    const query = useCommits('project-1', 'workspace-1', {
      source: 'branch',
      baseRefOid: range.baseRefOid,
      headRefOid: range.headRefOid,
    });
    return React.createElement(
      'div',
      { 'data-testid': 'branch-commits-list' },
      query.error instanceof Error ? query.error.message : 'pending'
    );
  },
}));
vi.mock('./components/section-header', () => ({ SectionHeader: () => null }));
vi.mock('./hooks/use-changes-view-mode', () => ({
  useChangesViewMode: () => ({ mode: 'flat', setMode: vi.fn() }),
}));

describe('PullRequestsSectionBody commit failures', () => {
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
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
      expect(host.querySelector('[data-testid="branch-commits-list"]')?.textContent).toBe(
        'Invalid git log output: malformed record'
      );
    });
    expect(log.error).toHaveBeenCalledTimes(1);
  });
});

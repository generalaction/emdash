import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommitRangeCommitsList } from './commits-list';

const mocks = vi.hoisted(() => ({ getLog: vi.fn() }));

vi.mock('@core/features/source-control/api/browser/client', () => ({
  checkoutSelector: (workspaceId: string) => ({ workspaceId }),
  getSourceControlClient: async () => ({ checkout: { getLog: mocks.getLog } }),
}));
vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project-1' }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspaceId: () => 'workspace-1',
  useTaskComposition: () => ({ activePane: null }),
}));
vi.mock(
  '@core/features/source-control/browser/diff-view/changes-panel/hooks/use-prefetch-diff-models',
  () => ({
    usePrefetchDiffModels: () => vi.fn(),
  })
);
vi.mock('@core/features/source-control/browser/diff-view/pane-selectors', () => ({
  activeDiffResource: () => null,
}));
vi.mock('@emdash/ui/react/components', () => ({
  EmptyState: ({ label }: { label: string }) => React.createElement('div', null, label),
}));
vi.mock('@emdash/ui/react/primitives', () => ({
  Button: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) =>
    React.createElement('button', props, children),
  RelativeTime: ({ value }: { value: number }) => React.createElement('span', null, value),
}));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 43,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: String(index),
        start: index * 43,
      })),
    measureElement: () => undefined,
  }),
}));
vi.mock('mobx-react-lite', () => ({ observer: <T>(component: T) => component }));
vi.mock('./use-commit-files', () => ({ useCommitFiles: () => ({ data: [] }) }));
vi.mock('../changes-list-item', () => ({ ChangesListItem: () => null }));
vi.mock('../nested-changes-tree', () => ({ NestedChangesTree: () => null }));

describe('CommitRangeCommitsList pagination failures', () => {
  let dom: JSDOM;
  let root: Root;
  let host: HTMLDivElement;
  let queryClient: QueryClient;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = dom.window.document.getElementById('root') as HTMLDivElement;
    root = createRoot(host);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mocks.getLog
      .mockResolvedValueOnce({
        success: true,
        data: {
          commits: Array.from({ length: 50 }, (_, index) => ({
            hash: `${index}`.padStart(40, '0'),
            parents: [],
            subject: `commit-${index}`,
            body: '',
            author: 'Test User',
            date: 1,
            isPushed: false,
            tags: [],
          })),
          totalCount: 51,
        },
      })
      .mockResolvedValue({
        success: false,
        error: { type: 'git_error', message: 'A'.repeat(64) },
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

  it('keeps loaded commits and retries only the failed page', async () => {
    const range = { source: 'branch' as const, baseRefOid: 'base', headRefOid: 'head' };
    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(CommitRangeCommitsList, { range })
        )
      );
    });

    await vi.waitFor(() => expect(host.textContent).toContain('Load more'));
    const loadMore = Array.from(host.querySelectorAll('button')).find(
      (button) => button.textContent === 'Load more'
    );
    expect(loadMore).toBeDefined();
    await act(async () => loadMore?.click());

    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
    expect(host.textContent).toContain('commit-0');
    expect(host.textContent).toContain('A'.repeat(64));
    expect(host.textContent).toContain('Retry');
    expect(host.textContent).not.toContain('Load more');
    const message = host.querySelector('[role="alert"] span');
    expect(message?.className).toContain('min-w-0');
    expect(message?.className).toContain('break-words');
    expect(mocks.getLog).toHaveBeenCalledTimes(2);
    expect(mocks.getLog.mock.calls.map(([input]) => input.options.skip)).toEqual([0, 50]);

    const retry = Array.from(host.querySelectorAll('button')).find(
      (button) => button.textContent === 'Retry'
    );
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    await vi.waitFor(() => expect(mocks.getLog).toHaveBeenCalledTimes(3));
    expect(mocks.getLog.mock.calls.map(([input]) => input.options.skip)).toEqual([0, 50, 50]);
    expect(host.textContent).toContain('commit-0');
  });
});

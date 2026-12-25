import { createListView } from '@emdash/ui/react/patterns';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock('@core/features/integrations/api/browser/use-project-account', () => ({
  useProjectAccount: () => undefined,
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => undefined,
}));
vi.mock('@root/src/core/services/pull-requests/browser', () => ({
  usePullRequestsStore: () => mocks.store,
}));

const { usePrViewState } = await import('./usePrViewState');

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

type FilterModel = {
  status?: string;
  authorUserIds?: string[];
  labelNames?: string[];
  assigneeUserIds?: string[];
};

/** The real list view, whose filter merges what it is given. */
function createFilteredListView() {
  return createListView({
    getItemId: (item: { url: string }) => item.url,
    source: { kind: 'sync', items: [] },
    filter: { kind: 'sync', initial: {} as FilterModel, apply: () => true },
  });
}

describe('usePrViewState filters', () => {
  let host: HTMLDivElement;
  let root: Root;
  let listView: ReturnType<typeof createFilteredListView>;
  let current: ReturnType<typeof usePrViewState>;

  function Harness() {
    current = usePrViewState('project-1', 'https://github.com/o/r', 'github');
    return null;
  }

  beforeEach(async () => {
    listView = createFilteredListView();
    mocks.store = {
      listView,
      filterOptions: { authors: [], labels: [], assignees: [] },
      syncState: () => undefined,
    };
    host = document.createElement('div');
    root = createRoot(host);
    await act(async () => root.render(<Harness />));
  });

  afterEach(async () => act(async () => root.unmount()));

  const model = () => listView.store.filter!.model;

  it('clearing a filter removes it from the list filter', async () => {
    await act(async () => {
      current.setSelectedAuthorLogin('author-1');
      current.setSelectedLabelNames(['bug']);
      current.setSelectedAssigneeLogin('assignee-1');
    });
    expect(model()).toMatchObject({
      status: 'open',
      authorUserIds: ['author-1'],
      labelNames: ['bug'],
      assigneeUserIds: ['assignee-1'],
    });

    await act(async () => current.setSelectedAuthorLogin(null));
    expect(model().authorUserIds).toBeUndefined();
    expect(model().labelNames).toEqual(['bug']);

    await act(async () => {
      current.removeLabel('bug');
      current.setSelectedAssigneeLogin(null);
    });
    expect(model().labelNames).toBeUndefined();
    expect(model().assigneeUserIds).toBeUndefined();
    expect(model().status).toBe('open');
  });
});

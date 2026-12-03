import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useProjectGitContext,
  type ProjectGitContext,
} from '@core/features/tasks/api/browser/create-task-modal/use-project-git-context';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  inspectProjectPath: vi.fn(),
  readCheckoutHead: vi.fn(),
}));

vi.mock('@core/features/source-control/api/browser/client', () => ({
  inspectProjectPath: mocks.inspectProjectPath,
  readCheckoutHead: mocks.readCheckoutHead,
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => ({ defaultBranchRef: undefined }),
}));
// Every project, plain directories included, has a repository workspace.
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectStore: () => ({}),
  asAvailableProject: () => ({
    project: { type: 'local', path: '/projects/notes', repositoryWorkspaceId: 'workspace-1' },
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let latest: ProjectGitContext | undefined;
function Probe() {
  latest = useProjectGitContext('project-1');
  return null;
}

describe('useProjectGitContext loading', () => {
  // One window for the file: the query library's focus and online managers are
  // global and keep listening to the window they first saw.
  let dom: JSDOM;
  let root: Root;
  let queryClient: QueryClient;

  beforeAll(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    dom.window.close();
  });

  beforeEach(() => {
    latest = undefined;
    mocks.inspectProjectPath.mockReset();
    mocks.readCheckoutHead.mockReset();
    // As in the app, which runs in a browser: failed queries retry three times,
    // over several seconds. Under Node the library would not retry by default.
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: 3 } } });
    root = createRoot(dom.window.document.getElementById('root') as HTMLDivElement);
  });

  afterEach(async () => {
    act(() => root.unmount());
    await queryClient.cancelQueries();
    queryClient.clear();
  });

  // The query library notifies observers on a timer, after act's microtasks.
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

  const render = () =>
    act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(Probe)
        )
      );
    });

  it('stops loading once the path inspection says the folder is not a repository, while the HEAD read is still retrying', async () => {
    const inspection = deferred<{ isGitRepo: boolean }>();
    mocks.inspectProjectPath.mockReturnValue(inspection.promise);
    // A folder that is not a repository has no HEAD to read.
    mocks.readCheckoutHead.mockRejectedValue(new Error('not a git repository'));
    await render();
    expect(latest?.loading).toBe(true);

    await act(async () => inspection.resolve({ isGitRepo: false }));
    await settle();

    expect(latest?.hasRepository).toBe(false);
    expect(latest?.loading).toBe(false);
    // The HEAD read failed once and is waiting to retry.
    expect(mocks.readCheckoutHead).toHaveBeenCalledTimes(1);
    expect(queryClient.isFetching({ queryKey: ['gitRepository', 'projectRootHead'] })).toBe(1);
  });

  it('keeps loading for a repository until its HEAD is read', async () => {
    const head = deferred<{ kind: 'branch'; ref: string }>();
    mocks.inspectProjectPath.mockResolvedValue({ isGitRepo: true });
    mocks.readCheckoutHead.mockReturnValue(head.promise);
    await render();
    await settle();
    expect(latest?.hasRepository).toBe(true);
    expect(latest?.loading).toBe(true);

    await act(async () => head.resolve({ kind: 'branch', ref: 'refs/heads/feature' }));
    await settle();

    expect(latest?.currentBranch).toBe('feature');
    expect(latest?.loading).toBe(false);
  });

  it('keeps loading while the path inspection is running', async () => {
    mocks.inspectProjectPath.mockReturnValue(new Promise(() => {}));
    mocks.readCheckoutHead.mockResolvedValue({ kind: 'branch', ref: 'refs/heads/main' });
    await render();
    await settle();

    expect(latest?.currentBranch).toBe('main');
    expect(latest?.loading).toBe(true);
  });
});

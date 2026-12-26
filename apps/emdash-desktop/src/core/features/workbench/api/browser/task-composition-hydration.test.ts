import { deferred } from '@emdash/shared/testing';
import { comparer, makeAutoObservable, reaction, runInAction } from 'mobx';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserSessionStore } from '@core/features/browser/api/browser/browser-session-store';
import type * as MementosBrowser from '@core/primitives/mementos/browser';
import type { PaneLayoutSnapshotDocument } from '@core/primitives/workbench-shell/browser/tabs/persistence';
import { TaskComposition } from './task-composition';

const mocks = vi.hoisted(() => ({
  layoutSnapshot: undefined as PaneLayoutSnapshotDocument | undefined,
  conversationLoad: undefined as Promise<void> | undefined,
  layoutReady: undefined as Promise<void> | undefined,
  workspaceAvailable: false,
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  asAvailableProject: () => undefined,
  getProjectStore: () => undefined,
}));
vi.mock('@core/features/workspaces/api/browser/stores/workspace-registry', () => ({
  workspaceRegistry: {
    acquire: () =>
      mocks.workspaceAvailable
        ? {
            path: '/workspace',
            sshConnectionId: undefined,
            get: () => ({
              hasData: false,
              stagedFileChanges: [],
              unstagedFileChanges: [],
              bindSession() {},
              unbindSession() {},
            }),
          }
        : null,
    release: vi.fn(),
    activate: vi.fn(),
  },
}));
vi.mock('@core/features/tasks/api/browser/stores/preview-server-store', () => ({
  PreviewServerStore: class {
    start() {}
    dispose() {}
  },
}));
vi.mock('@core/features/source-control/api/browser/stores/pr-store', () => ({
  PrStore: class {
    bindDetails() {}
    dispose() {}
  },
}));
vi.mock('@core/features/source-control/api/browser/diff-view/stores/diff-view-store', () => ({
  DiffViewStore: class {
    changesView = { expandedSections: { pullRequests: false } };
    dispose() {}
  },
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskPrAssociationStore: () => ({}),
}));
vi.mock('@core/features/editor/api/browser/task-editor/stores/editor-view-store', () => ({
  EditorViewStore: class {
    startFiles() {}
    disposeFiles() {}
    dispose() {}
  },
}));
vi.mock('@core/features/terminals/api/browser/task-terminal/terminal-tab-view-store', () => ({
  TerminalTabViewStore: class {
    dispose() {}
  },
}));
vi.mock('@core/features/tasks/api/browser/stores/task-navigation-participant', () => ({
  TaskNavigationParticipant: class {},
}));
vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({
    currentRef: { viewId: 'machines', params: {} },
    attachParticipant: () => () => {},
    reportLocation() {},
  }),
}));
vi.mock('@core/primitives/telemetry/browser/focus-tracker', () => ({
  focusTracker: { transition() {} },
}));
vi.mock('@core/features/settings/api/browser/app-settings-client', () => ({
  getAppSettingValueSnapshot: () => undefined,
}));
vi.mock('@core/features/browser/api/browser/client', () => ({
  getBrowserClient: async () => ({
    events: { subscribe: async () => () => {} },
    unregisterSession: async () => {},
  }),
}));
vi.mock('@core/primitives/mementos/browser', async (importOriginal) => {
  const actual = await importOriginal<typeof MementosBrowser>();
  return {
    ...actual,
    getMementoClient: () => ({
      subject: () => ({
        ready: Promise.resolve(),
        isHydrated: true,
        handle: (definition: { id: string; default: unknown }) => {
          let value =
            definition.id === 'tasks.pane-layout' && mocks.layoutSnapshot
              ? mocks.layoutSnapshot
              : definition.default;
          return {
            get value() {
              return value;
            },
            set value(next: unknown) {
              value = next;
            },
            ready: mocks.layoutReady ?? Promise.resolve(),
            isPending: false,
            hasStoredValue: definition.id === 'tasks.pane-layout' && !!mocks.layoutSnapshot,
            read: () => value,
            update: (next: unknown | ((current: unknown) => unknown)) => {
              value =
                typeof next === 'function' ? (next as (current: unknown) => unknown)(value) : next;
            },
            reset: async () => {},
            flush: async () => {},
            autoPersist: (read: () => unknown) =>
              reaction(
                read,
                (next) => {
                  value = next;
                },
                { equals: comparer.structural }
              ),
            dispose: async () => {},
          };
        },
        release: async () => {},
      }),
    }),
  };
});

afterEach(() => {
  browserSessionStore.clear();
  mocks.layoutSnapshot = undefined;
  mocks.conversationLoad = undefined;
  mocks.layoutReady = undefined;
  mocks.workspaceAvailable = false;
});

type TaskState = 'provisioned' | 'unprovisioned';

function savedBrowserLayout(): PaneLayoutSnapshotDocument {
  const restoredSession = browserSessionStore.createSession({
    projectId: 'project-1',
    workspaceId: 'workspace-1',
    taskId: 'task-1',
    initialUrl: 'https://saved.test',
  });
  return {
    version: '2',
    groups: [
      {
        groupId: 'default',
        tabManager: {
          tabs: [
            {
              kind: 'browser',
              tabId: 'restored',
              isPreview: false,
              browserId: restoredSession.browserId,
              session: restoredSession,
            },
          ],
          activeTabId: 'restored',
        },
      },
    ],
    activeGroupId: 'default',
  };
}

function createComposition(initialState: TaskState) {
  const taskStore = makeAutoObservable({
    state: initialState,
    workspaceId: 'workspace-1',
    workspacePath: initialState === 'provisioned' ? '/workspace' : undefined,
    workspaceSshConnectionId: undefined as string | undefined,
  });
  const conversations = {
    conversations: new Map(),
    list: {
      data: undefined,
      load: vi.fn(() => mocks.conversationLoad ?? Promise.resolve()),
    },
    setInitialSizeResolver: vi.fn(),
  };
  const composition = new TaskComposition(
    'project-1',
    'task-1',
    'workspace-1',
    taskStore as never,
    { hostAccess: undefined, terminals: new Map(), isLoaded: true } as never,
    conversations as never,
    {} as never
  );
  return { composition, taskStore, conversations };
}

function startWorkspace(taskStore: { state: TaskState; workspacePath?: string }): void {
  mocks.workspaceAvailable = true;
  runInAction(() => {
    taskStore.state = 'provisioned';
    taskStore.workspacePath = '/workspace-started';
  });
}

function browserUrls(composition: TaskComposition): string[] {
  return composition.paneLayout.focusedPane.tabOrder.map((tabId) => {
    const entry = composition.paneLayout.focusedPane.entries.get(tabId);
    return entry?.kind === 'browser'
      ? (entry.state as { session: { currentUrl: string } }).session.currentUrl
      : (entry?.kind ?? 'unknown');
  });
}

describe('TaskComposition pane hydration', () => {
  it('replays tabs opened while an idle task starts, in order, with the last active', async () => {
    mocks.layoutSnapshot = savedBrowserLayout();
    const layoutReady = deferred<void>();
    mocks.layoutReady = layoutReady.promise;
    const { composition, taskStore } = createComposition('unprovisioned');

    composition.paneLayout.open('browser', { initialUrl: 'https://a.test' });
    composition.paneLayout.open('browser', { initialUrl: 'https://b.test' });
    composition.paneLayout.open('browser', { initialUrl: 'https://closed.test' });
    const closedTabId = composition.paneLayout.focusedPane.tabOrder.at(-1);
    composition.paneLayout.focusedPane.closeTab(closedTabId!);
    expect(browserUrls(composition)).toEqual(['https://a.test/', 'https://b.test/']);

    startWorkspace(taskStore);
    layoutReady.resolve();
    await vi.waitFor(() =>
      expect(browserUrls(composition)).toEqual([
        'https://saved.test/',
        'https://a.test/',
        'https://b.test/',
      ])
    );
    expect(composition.paneLayout.focusedPane.activeEntry?.state).toMatchObject({
      session: { currentUrl: 'https://b.test/' },
    });
    composition.dispose();
  });

  it('keeps a tab opened during loading when teardown happens before restore', async () => {
    mocks.layoutSnapshot = savedBrowserLayout();
    const loading = deferred<void>();
    mocks.conversationLoad = loading.promise;
    mocks.workspaceAvailable = true;
    const { composition, taskStore, conversations } = createComposition('provisioned');
    await vi.waitFor(() => expect(conversations.list.load).toHaveBeenCalledOnce());

    composition.paneLayout.open('browser', { initialUrl: 'https://a.test' });
    runInAction(() => {
      taskStore.state = 'unprovisioned';
      taskStore.workspacePath = undefined;
    });
    await vi.waitFor(() => expect(browserUrls(composition)).toEqual(['https://a.test/']));

    loading.resolve();
    await vi.waitFor(() =>
      expect(browserUrls(composition)).toEqual(['https://saved.test/', 'https://a.test/'])
    );
    composition.dispose();
  });

  it('keeps tabs across teardown and restart during the same load', async () => {
    mocks.layoutSnapshot = savedBrowserLayout();
    const loading = deferred<void>();
    mocks.conversationLoad = loading.promise;
    mocks.workspaceAvailable = true;
    const { composition, taskStore, conversations } = createComposition('provisioned');
    await vi.waitFor(() => expect(conversations.list.load).toHaveBeenCalledOnce());
    composition.paneLayout.open('browser', { initialUrl: 'https://a.test' });

    runInAction(() => {
      taskStore.state = 'unprovisioned';
      taskStore.workspacePath = undefined;
    });
    await vi.waitFor(() => expect(browserUrls(composition)).toEqual(['https://a.test/']));

    startWorkspace(taskStore);
    composition.paneLayout.open('browser', { initialUrl: 'https://b.test' });
    expect(browserUrls(composition)).toEqual(['https://a.test/', 'https://b.test/']);

    loading.resolve();
    await vi.waitFor(() =>
      expect(browserUrls(composition)).toEqual([
        'https://saved.test/',
        'https://a.test/',
        'https://b.test/',
      ])
    );
    expect(composition.paneLayout.focusedPane.activeEntry?.state).toMatchObject({
      session: { currentUrl: 'https://b.test/' },
    });
    composition.dispose();
  });

  it('keeps the same browser session for a tab opened before the restore', async () => {
    mocks.layoutSnapshot = savedBrowserLayout();
    const createSession = vi.spyOn(browserSessionStore, 'createSession');
    const { composition, taskStore } = createComposition('unprovisioned');
    composition.paneLayout.open('browser', { initialUrl: 'https://a.test' });
    const opened = composition.paneLayout.focusedPane.activeEntry;

    startWorkspace(taskStore);
    await vi.waitFor(() =>
      expect(browserUrls(composition)).toEqual(['https://saved.test/', 'https://a.test/'])
    );

    expect(composition.paneLayout.focusedPane.activeEntry).toBe(opened);
    expect(createSession).toHaveBeenCalledOnce();
    expect(browserSessionStore.activeSessions).toHaveLength(2);
    createSession.mockRestore();
    composition.dispose();
    expect(browserSessionStore.activeSessions).toHaveLength(0);
  });

  it('restores the saved layout once after a first load that failed', async () => {
    mocks.layoutSnapshot = savedBrowserLayout();
    mocks.conversationLoad = Promise.reject(new Error('conversations unavailable'));
    mocks.workspaceAvailable = true;
    const { composition, taskStore } = createComposition('provisioned');
    await vi.waitFor(() => expect(composition.diffView).not.toBeNull());
    composition.paneLayout.open('browser', { initialUrl: 'https://a.test' });
    expect(browserUrls(composition)).toEqual(['https://a.test/']);

    mocks.conversationLoad = undefined;
    startWorkspace(taskStore);
    await vi.waitFor(() =>
      expect(browserUrls(composition)).toEqual(['https://saved.test/', 'https://a.test/'])
    );
    composition.dispose();
  });

  it('keeps the open tabs when a saved tab fails, and restores after a restart', async () => {
    mocks.layoutSnapshot = savedBrowserLayout();
    browserSessionStore.clear();
    vi.spyOn(browserSessionStore, 'restoreSession').mockImplementationOnce(() => {
      throw new Error('session unavailable');
    });
    mocks.workspaceAvailable = true;
    const { composition, taskStore } = createComposition('provisioned');
    composition.paneLayout.open('browser', { initialUrl: 'https://queued.test' });
    await vi.waitFor(() => expect(composition.diffView).not.toBeNull());
    composition.paneLayout.open('browser', { initialUrl: 'https://a.test' });
    expect(browserUrls(composition)).toEqual(['https://queued.test/', 'https://a.test/']);

    startWorkspace(taskStore);
    await vi.waitFor(() =>
      expect(browserUrls(composition)).toEqual([
        'https://saved.test/',
        'https://queued.test/',
        'https://a.test/',
      ])
    );
    expect(browserSessionStore.activeSessions).toHaveLength(3);
    composition.dispose();
    expect(browserSessionStore.activeSessions).toHaveLength(0);
  });

  it('releases a queued tab when loading the saved layout fails', async () => {
    const layoutReady = deferred<void>();
    mocks.layoutReady = layoutReady.promise;
    mocks.workspaceAvailable = true;
    const { composition, conversations } = createComposition('provisioned');
    await vi.waitFor(() => expect(conversations.list.load).toHaveBeenCalledOnce());
    const releasePendingOpens = vi.spyOn(composition.paneLayout, 'releasePendingOpens');
    composition.paneLayout.open('browser', { initialUrl: 'https://queued.test' });
    layoutReady.reject(new Error('saved layout unavailable'));

    await vi.waitFor(() => expect(browserUrls(composition)).toEqual(['https://queued.test/']));
    expect(releasePendingOpens).toHaveBeenCalledOnce();
    composition.dispose();
  });
});

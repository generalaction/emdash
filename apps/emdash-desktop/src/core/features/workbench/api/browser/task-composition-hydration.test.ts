import { deferred } from '@emdash/shared/testing';
import { makeAutoObservable, runInAction } from 'mobx';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserSessionStore } from '@core/features/browser/api/browser/browser-session-store';
import type * as MementosBrowser from '@core/primitives/mementos/browser';
import type { PaneLayoutSnapshotDocument } from '@core/primitives/workbench-shell/browser/tabs/persistence';
import { TaskComposition } from './task-composition';

const mocks = vi.hoisted(() => ({
  layoutSnapshot: undefined as PaneLayoutSnapshotDocument | undefined,
  loadGate: undefined as Promise<void> | undefined,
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
            ready: mocks.loadGate ?? Promise.resolve(),
            isPending: false,
            hasStoredValue: definition.id === 'tasks.pane-layout' && !!mocks.layoutSnapshot,
            read: () => value,
            update: (next: unknown | ((current: unknown) => unknown)) => {
              value =
                typeof next === 'function' ? (next as (current: unknown) => unknown)(value) : next;
            },
            reset: async () => {},
            flush: async () => {},
            autoPersist: () => () => {},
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
  mocks.loadGate = undefined;
  mocks.workspaceAvailable = false;
});

describe('TaskComposition pane hydration', () => {
  it('keeps a tab opened before workspace hydration exactly once and active', async () => {
    const restoredSession = browserSessionStore.createSession({
      projectId: 'project-1',
      workspaceId: 'workspace-1',
      taskId: 'task-1',
    });
    mocks.layoutSnapshot = {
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
    const loading = deferred<void>();
    mocks.loadGate = loading.promise;
    const taskStore = makeAutoObservable({
      state: 'provisioned' as const,
      workspaceId: 'workspace-1',
      workspacePath: '/workspace',
      workspaceSshConnectionId: undefined as string | undefined,
    });
    const conversations = {
      conversations: new Map(),
      list: {
        data: undefined,
        load: vi.fn(() => mocks.loadGate!),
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

    composition.paneLayout.open('browser', { initialUrl: 'https://example.test' });
    expect(composition.paneLayout.focusedPane.tabOrder).toHaveLength(0);

    mocks.workspaceAvailable = true;
    runInAction(() => {
      taskStore.workspacePath = '/workspace-reconnected';
    });
    loading.resolve();
    await vi.waitFor(() => expect(composition.paneLayout.focusedPane.tabOrder).toHaveLength(2));

    const pane = composition.paneLayout.focusedPane;
    expect(pane.entries.get(pane.resolvedActiveTabId!)?.kind).toBe('browser');
    expect(pane.entries.size).toBe(2);
    composition.dispose();
  });
});

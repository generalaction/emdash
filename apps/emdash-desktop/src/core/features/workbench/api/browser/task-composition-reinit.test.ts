import { deferred } from '@emdash/shared/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskComposition } from './task-composition';

vi.mock('@core/features/tasks/api/browser/stores/preview-server-store', () => ({
  PreviewServerStore: class {
    start() {}
    dispose() {}
  },
}));
vi.mock('@core/features/source-control/api/browser/stores/pr-store', () => ({
  PrStore: class {
    constructor(
      readonly projectId: string,
      readonly workspaceId: string,
      _repository: unknown,
      readonly checkout: { path: string }
    ) {}
    bindDetails() {}
    dispose() {}
  },
}));
vi.mock('@core/features/source-control/api/browser/diff-view/stores/diff-view-store', () => ({
  DiffViewStore: class {
    dispose() {}
  },
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskPrAssociationStore: () => ({}),
}));
vi.mock('@core/features/workspaces/api/browser/stores/workspace-registry', () => ({
  workspaceRegistry: {
    acquire: ({ path, sshConnectionId }: { path: string; sshConnectionId?: string }) => {
      const store = { path, hasData: false, bindSession() {}, unbindSession() {} };
      return { path, sshConnectionId, get: () => store };
    },
    release: vi.fn(),
    activate: vi.fn(),
  },
}));

function harness() {
  const hydrated = deferred<void>();
  const startFiles = vi.fn();
  const taskStore = {
    state: 'provisioned',
    workspaceId: 'workspace-1',
    workspacePath: '/old',
    workspaceSshConnectionId: undefined as string | undefined,
  };
  const task = Object.create(TaskComposition.prototype) as TaskComposition;
  const values: Record<string, unknown> = {
    projectId: 'project-1',
    workspaceId: 'workspace-1',
    diffView: null,
    prStore: null,
    previewServers: null,
    paneLayout: {
      startPersistence: vi.fn(),
      stopPersistence: vi.fn(),
      releasePendingOpens: vi.fn(),
    },
    editorView: { startFiles, disposeFiles: vi.fn() },
    _taskStore: taskStore,
    _terminals: { hostAccess: undefined },
    _gitRepository: {},
    _sessionDisposers: [],
    _workspace: null,
    _acquiredWorkspaceId: null,
    _activated: false,
    _initializing: false,
    _diffPreferencesHandle: {},
    _diffSelectionHandle: {},
    hydrateAndSeedPaneLayout: () => hydrated.promise,
  };
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(task, key, { value, writable: true });
  }
  const sync = () => (task as unknown as { syncWorkspace(): void }).syncWorkspace();
  const release = async () => {
    hydrated.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { task, taskStore, sync, release, startFiles };
}

describe('TaskComposition workspace change while the first initialization is pending', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('workspace change during layout hydrate initializes the new workspace', async () => {
    const h = harness();
    h.sync();
    h.taskStore.workspacePath = '/new';
    h.sync();
    await h.release();

    expect(h.task.prStore).toMatchObject({
      workspaceId: 'workspace-1',
      checkout: { path: '/new' },
    });
    expect(h.task.diffView).not.toBeNull();
    expect(h.task.previewServers).not.toBeNull();
    expect(h.startFiles).toHaveBeenCalledExactlyOnceWith('/new', undefined);
  });

  it('initializes nothing when the workspace is gone by then', async () => {
    const h = harness();
    h.sync();
    h.taskStore.state = 'unprovisioned';
    h.sync();
    await h.release();

    expect(h.task.prStore).toBeNull();
    expect(h.task.previewServers).toBeNull();
    expect(h.startFiles).not.toHaveBeenCalled();
  });

  it('releases queued opens when the workspace never starts', () => {
    const h = harness();
    h.taskStore.state = 'unprovisioned';

    h.sync();

    expect(h.task.paneLayout.releasePendingOpens).toHaveBeenCalledOnce();
  });
});

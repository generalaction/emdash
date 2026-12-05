import { err, ok, type Result } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { action, observable } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import type { TreeMutationError } from '@core/features/editor/browser/task-editor/stores/files-store';
import type { TaskEditorTreeState } from '@core/features/tasks/contributions/mementos';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import type { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import { EditorViewStore, promptForPendingConflicts } from './editor-view-store';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('@emdash/ui/react/primitives', () => ({ toast: { error: toastError } }));
const save = vi.hoisted(() => vi.fn());
vi.mock('@core/features/editor/api/browser/open-file-store/open-file-store', () => ({
  openFileStore: { save },
}));

const isTreeExcluded = (path: string) => path.split('/').includes('dist');

function mementoHandle(initial: TaskEditorTreeState): MementoHandle<TaskEditorTreeState> {
  let value = initial;
  return {
    get value() {
      return value;
    },
    ready: Promise.resolve(),
    isPending: false,
    hasStoredValue: true,
    read: () => value,
    update: (next) => {
      value = typeof next === 'function' ? next(value) : next;
    },
    reset: async () => {},
    flush: async () => {},
    autoPersist: () => (() => {}) as ReturnType<MementoHandle<TaskEditorTreeState>['autoPersist']>,
    dispose: async () => {},
  };
}

describe('EditorViewStore file reveal', () => {
  it.each(['/repo/dist/app.js', '/elsewhere/app.ts'])(
    'skips revealing %s, which has no tree row, without an error',
    async (path) => {
      const store = new EditorViewStore(
        { groups: [] } as unknown as PaneLayoutStore,
        'project-1',
        'workspace-1',
        mementoHandle({ version: '1', expandedPaths: [] })
      );
      const revealFile = vi.fn();
      store.files = { rootPath: '/repo', revealFile, isTreeExcluded } as unknown as NonNullable<
        EditorViewStore['files']
      >;

      await store.revealFile(path);

      expect(revealFile).not.toHaveBeenCalled();
      expect(store.revealFileRequest).toBeNull();
    }
  );

  it('runs Runtime reveal once and exposes a consumable presentation request', async () => {
    const treeHandle = mementoHandle({ version: '1', expandedPaths: [] });
    const store = new EditorViewStore(
      { groups: [] } as unknown as PaneLayoutStore,
      'project-1',
      'workspace-1',
      treeHandle
    );
    const revealFile = vi.fn().mockResolvedValue(ok(['/repo/src']));
    store.files = { rootPath: '/repo', revealFile, isTreeExcluded } as unknown as NonNullable<
      EditorViewStore['files']
    >;

    await store.revealFile('/repo/src/app.ts');

    expect(revealFile).toHaveBeenCalledOnce();
    expect(revealFile).toHaveBeenCalledWith('/repo/src/app.ts', {
      signal: expect.any(AbortSignal),
    });
    expect(treeHandle.value.expandedPaths).toEqual(['/repo/src']);
    expect(store.revealFileRequest).toEqual({
      id: 1,
      path: '/repo/src/app.ts',
      status: 'ready',
    });

    store.consumeRevealFileRequest(2);
    expect(store.revealFileRequest?.id).toBe(1);
    store.consumeRevealFileRequest(1);
    expect(store.revealFileRequest).toBeNull();
    expect(revealFile).toHaveBeenCalledOnce();
  });

  it('ignores a reveal completion superseded by a newer request', async () => {
    const treeHandle = mementoHandle({ version: '1', expandedPaths: [] });
    const store = new EditorViewStore(
      { groups: [] } as unknown as PaneLayoutStore,
      'project-1',
      'workspace-1',
      treeHandle
    );
    const first = deferred<Result<string[], TreeMutationError>>();
    const second = deferred<Result<string[], TreeMutationError>>();
    const revealFile = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    store.files = { rootPath: '/repo', revealFile, isTreeExcluded } as unknown as NonNullable<
      EditorViewStore['files']
    >;

    const firstRun = store.revealFile('/repo/old/file.ts');
    await vi.waitFor(() => expect(revealFile).toHaveBeenCalledOnce());
    const secondRun = store.revealFile('/repo/new/file.ts');
    second.resolve(ok(['/repo/new']));
    await secondRun;
    first.resolve(ok(['/repo/old']));
    await firstRun;

    expect(treeHandle.value.expandedPaths).toEqual(['/repo/new']);
    expect(store.revealFileRequest).toEqual({
      id: 2,
      path: '/repo/new/file.ts',
      status: 'ready',
    });
  });

  it('cancels the Runtime reveal superseded by a newer request', async () => {
    const treeHandle = mementoHandle({ version: '1', expandedPaths: [] });
    const store = new EditorViewStore(
      { groups: [] } as unknown as PaneLayoutStore,
      'project-1',
      'workspace-1',
      treeHandle
    );
    const first = deferred<Result<string[], TreeMutationError>>();
    let firstSignal: AbortSignal | undefined;
    const revealFile = vi.fn(
      (
        path: string,
        options?: { signal?: AbortSignal }
      ): Promise<Result<string[], TreeMutationError>> => {
        if (path === '/repo/old/file.ts') {
          firstSignal = options?.signal;
          return first.promise;
        }
        return Promise.resolve(ok(['/repo/new']));
      }
    );
    store.files = { rootPath: '/repo', revealFile, isTreeExcluded } as unknown as NonNullable<
      EditorViewStore['files']
    >;

    const firstRun = store.revealFile('/repo/old/file.ts');
    await vi.waitFor(() => expect(firstSignal).toBeDefined());
    const secondRun = store.revealFile('/repo/new/file.ts');

    expect(firstSignal?.aborted).toBe(true);
    first.resolve(ok(['/repo/old']));
    await Promise.all([firstRun, secondRun]);
    expect(store.revealFileRequest).toMatchObject({
      path: '/repo/new/file.ts',
      status: 'ready',
    });
  });
});

describe('EditorViewStore save failures', () => {
  function storeWithDirtyFile() {
    const store = new EditorViewStore(
      { groups: [] } as unknown as PaneLayoutStore,
      'project-1',
      'workspace-1',
      mementoHandle({ version: '1', expandedPaths: [] })
    );
    const entry = { dirty: true, conflicted: false };
    (store as unknown as { openEntryForPath: () => unknown }).openEntryForPath = () => entry;
    return store;
  }

  it('tells the user when a file is too large to transfer in one piece', async () => {
    toastError.mockClear();
    save.mockResolvedValueOnce(
      err({ type: 'too-large', message: 'This file is too large to transfer in one piece.' })
    );
    await storeWithDirtyFile().saveFile('/repo/big.txt');
    expect(toastError).toHaveBeenCalledWith('Save failed', {
      description: 'This file is too large to transfer in one piece.',
    });
  });

  it('only logs other save failures, as before', async () => {
    toastError.mockClear();
    save.mockResolvedValueOnce(err({ type: 'write-failed', message: '{"type":"not-found"}' }));
    await storeWithDirtyFile().saveFile('/repo/gone.txt');
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe('promptForPendingConflicts', () => {
  it('opens one dialog per conflict even when opening it touches observed state', async () => {
    // Like ModalStore.open: reads the stack and writes a new one.
    const modalStack = observable.box<string[]>([]);
    const answer = deferred<Result<boolean, unknown>>();
    const prompt = vi.fn(
      action((filePath: string) => {
        modalStack.set([...modalStack.get(), filePath]);
        return answer.promise;
      })
    );
    const resolveConflict = vi.fn(async () => {});
    const view = Object.assign(
      observable({ pendingConflictPath: null as string | null, openFilePaths: ['/repo/a.txt'] }),
      { resolveConflict }
    );
    const stop = promptForPendingConflicts(view, prompt);

    action(() => {
      view.pendingConflictPath = '/repo/a.txt';
    })();
    action(() => {
      view.openFilePaths = ['/repo/a.txt', '/repo/b.txt'];
    })();
    answer.resolve(ok(false));
    await answer.promise;
    await Promise.resolve();
    stop();

    expect(prompt).toHaveBeenCalledOnce();
    expect(modalStack.get()).toEqual(['/repo/a.txt']);
    expect(resolveConflict).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('waits until the conflicted file is open', () => {
    const prompt = vi.fn(() => new Promise<Result<boolean, unknown>>(() => {}));
    const view = observable({
      pendingConflictPath: '/repo/a.txt' as string | null,
      openFilePaths: [] as string[],
      resolveConflict: vi.fn(async () => {}),
    });
    const stop = promptForPendingConflicts(view, prompt);
    expect(prompt).not.toHaveBeenCalled();

    action(() => {
      view.openFilePaths = ['/repo/a.txt'];
    })();
    stop();

    expect(prompt).toHaveBeenCalledExactlyOnceWith('/repo/a.txt');
  });
});

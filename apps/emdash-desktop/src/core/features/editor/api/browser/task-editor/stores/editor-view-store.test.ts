import { err, ok, type Result } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { observable, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import type { TreeMutationError } from '@core/features/editor/browser/task-editor/stores/files-store';
import type { TaskEditorTreeState } from '@core/features/tasks/contributions/mementos';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import { handle } from '@core/primitives/mementos/browser/testing';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import { dismissWhenFileCloses, EditorViewStore } from './editor-view-store';

const toastError = vi.hoisted(() => vi.fn());
const toastInfo = vi.hoisted(() => vi.fn());
vi.mock('@emdash/ui/react/primitives', () => ({ toast: { error: toastError, info: toastInfo } }));
const save = vi.hoisted(() => vi.fn());
const reloadFromDisk = vi.hoisted(() => vi.fn());
const rekey = vi.hoisted(() => vi.fn());
const discardDeleted = vi.hoisted(() => vi.fn());
vi.mock('@core/features/editor/api/browser/open-file-store/open-file-store', () => ({
  openFileStore: { save, reloadFromDisk, rekey, discardDeleted },
}));

const isTreeExcluded = (path: string) => path.split('/').includes('dist');

function mementoHandle(initial: TaskEditorTreeState): MementoHandle<TaskEditorTreeState> {
  return handle(initial);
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

describe('EditorViewStore renames', () => {
  it('leaves the tabs of a file whose unsaved text could not move, and says so', async () => {
    const tab = (tabId: string, path: string) => ({
      kind: 'file',
      tabId,
      resource: { path, ref: hostFileRefFromNativePath(path) },
    });
    const panes = [
      { resolvedTabs: [tab('kept', '/repo/old/a.ts'), tab('moved', '/repo/old/c.ts')] },
      { resolvedTabs: [tab('kept-too', '/repo/old/a.ts')] },
    ].map((pane) => ({ ...pane, retargetEntry: vi.fn() }));
    const store = new EditorViewStore(
      { groups: panes.map((pane) => ({ pane })) } as unknown as PaneLayoutStore,
      'project-1',
      'workspace-1',
      mementoHandle({ version: '1', expandedPaths: [] })
    );
    rekey.mockResolvedValueOnce('kept-old-path').mockResolvedValueOnce(undefined);

    await store.retargetOpenFiles('/repo/old', '/repo/new');

    expect(rekey).toHaveBeenCalledTimes(2);
    expect(panes[0].retargetEntry.mock.calls).toEqual([
      ['moved', { state: { path: '/repo/new/c.ts' } }],
    ]);
    expect(panes[1].retargetEntry).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledExactlyOnceWith(
      'Unsaved changes to a.ts are still in its old tab',
      expect.anything()
    );
  });
});

describe('EditorViewStore deletes', () => {
  function setup(paths: string[]) {
    const onBeforeClose = vi.fn(() => false);
    const registry = createTabRegistry([
      {
        kind: 'file',
        resourceKey: (state: { path: string }) => state.path,
        initialize: ({ state }: { state: { path: string } }) => ({
          path: state.path,
          ref: hostFileRefFromNativePath(state.path),
          dispose: vi.fn(),
        }),
        onBeforeClose,
        dispose() {},
        TabBarItem: () => null,
        TabBarItemDragPreview: () => null,
        TabContent: () => null,
      },
    ]);
    const layout = new PaneLayoutStore(registry, { viewId: 'test-view' });
    for (const path of paths) layout.open('file', { path });
    const store = new EditorViewStore(
      layout as unknown as PaneLayoutStore,
      'project-1',
      'workspace-1',
      mementoHandle({ version: '1', expandedPaths: [] })
    );
    return { layout, store, onBeforeClose };
  }

  const folder = (path: string) => ({
    ref: hostFileRefFromNativePath(path),
    includeDescendants: true,
  });

  it('closes the tabs below a deleted folder in every pane without asking', async () => {
    const { layout, store, onBeforeClose } = setup([
      '/repo/dir2/a.ts',
      '/repo/dir/sub/b.ts',
      '/repo/dir/a.ts',
    ]);
    // The left pane is emptied by the delete and leaves the layout while tabs are closing.
    const right = layout.groups[0].paneId;
    const left = layout.insertPane(right, 'left')!;
    const tab = layout.groups[1].pane.resolvedTabs.at(-1)!;
    layout.moveTab(tab.tabId, right, left);
    expect(store.openFilePaths).toEqual([
      '/repo/dir/a.ts',
      '/repo/dir2/a.ts',
      '/repo/dir/sub/b.ts',
    ]);

    await store.discardDeleted(folder('/repo/dir'));

    expect(discardDeleted).toHaveBeenLastCalledWith(folder('/repo/dir'));
    expect(store.openFilePaths).toEqual(['/repo/dir2/a.ts']);
    expect(onBeforeClose).not.toHaveBeenCalled();
    layout.dispose();
  });

  it('drops queued conflicts of deleted files and keeps the others', async () => {
    const { layout, store } = setup([]);
    store.pendingConflictPaths = ['/repo/dir/a.ts', '/repo/dir2/a.ts'];
    await store.discardDeleted(folder('/repo/dir'));
    expect(store.pendingConflictPaths).toEqual(['/repo/dir2/a.ts']);
    layout.dispose();
  });

  it('waits for a rename that is still moving unsaved text to the deleted path', async () => {
    discardDeleted.mockClear();
    const { layout, store } = setup(['/repo/old/a.ts']);
    const moving = deferred<undefined>();
    rekey.mockReturnValueOnce(moving.promise);
    const renaming = store.retargetOpenFiles('/repo/old', '/repo/new');
    const deleting = store.discardDeleted(folder('/repo/new'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(discardDeleted).not.toHaveBeenCalled();

    moving.resolve(undefined);
    await Promise.all([renaming, deleting]);

    expect(discardDeleted).toHaveBeenCalledOnce();
    expect(store.openFilePaths).toEqual([]);
    layout.dispose();
  });
});

describe('save-conflict prompts', () => {
  type Answer = ReturnType<typeof deferred<Result<boolean, unknown>>>;

  function setup() {
    const entries = {
      '/repo/a.ts': { dirty: true, conflicted: true },
      '/repo/b.ts': { dirty: true, conflicted: true },
    };
    const resources = observable.array(
      Object.entries(entries).map(([path, entry]) => ({ path, entry })),
      { deep: false }
    );
    const paneLayout = {
      groups: [{ pane: { resourcesOfKind: () => resources.slice() } }],
    } as unknown as PaneLayoutStore;
    const store = new EditorViewStore(
      paneLayout,
      'project-1',
      'workspace-1',
      mementoHandle({ version: '1', expandedPaths: [] })
    );
    const answers: Array<{ path: string; answer: Answer }> = [];
    const prompt = vi.fn((path: string) => {
      const answer = deferred<Result<boolean, unknown>>();
      answers.push({ path, answer });
      return answer.promise;
    });
    return { store, entries, resources, answers, prompt };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('asks about each file in turn and applies each answer to its own file', async () => {
    save.mockReset().mockResolvedValue(ok(undefined));
    reloadFromDisk.mockClear();
    const { store, entries, answers, prompt } = setup();
    const detach = store.attachConflictPrompt(prompt);

    await store.saveAllFiles();
    expect(answers.map((a) => a.path)).toEqual(['/repo/a.ts']);

    answers[0].answer.resolve(err('dismissed'));
    await settle();
    expect(answers.map((a) => a.path)).toEqual(['/repo/a.ts', '/repo/b.ts']);

    answers[1].answer.resolve(ok(false));
    await settle();
    expect(save).toHaveBeenCalledExactlyOnceWith(entries['/repo/b.ts'], { overwrite: true });
    expect(reloadFromDisk).not.toHaveBeenCalled();
    detach();
  });

  const unsaved = 'Your changes to this file are still unsaved.';
  it.each([
    [
      'write',
      () => save.mockResolvedValueOnce(err({ type: 'write-failed', message: '{}' })),
      unsaved,
    ],
    [
      'size check',
      () => save.mockResolvedValueOnce(err({ type: 'too-large', message: 'Too large.' })),
      'Too large.',
    ],
    ['call', () => save.mockRejectedValueOnce(new Error('connection lost')), unsaved],
  ])('Keep Mine reports a failed overwrite and asks again: failed %s', async (_, fail, reason) => {
    save.mockReset();
    toastError.mockClear();
    const { store, answers, prompt } = setup();
    const detach = store.attachConflictPrompt(prompt);
    await store.saveFile('/repo/a.ts');

    fail();
    answers[0].answer.resolve(ok(false));
    await settle();

    expect(toastError).toHaveBeenCalledExactlyOnceWith('Save failed', {
      description: reason,
    });
    expect(answers.map((a) => a.path)).toEqual(['/repo/a.ts', '/repo/a.ts']);
    detach();
  });

  it('asks again on the next save after a dialog was dismissed, writing nothing', async () => {
    save.mockClear();
    const { store, answers, prompt } = setup();
    const detach = store.attachConflictPrompt(prompt);

    await store.saveFile('/repo/a.ts');
    answers[0].answer.resolve(err('dismissed'));
    await settle();
    expect(save).not.toHaveBeenCalled();

    await store.saveFile('/repo/a.ts');
    expect(answers.map((a) => a.path)).toEqual(['/repo/a.ts', '/repo/a.ts']);
    detach();
  });

  it('asks nothing on top of a dialog whose file was closed, and adds no duplicate', async () => {
    const { store, resources, answers, prompt } = setup();
    const detach = store.attachConflictPrompt(prompt);
    await store.saveAllFiles();
    const a = resources[0]!;

    runInAction(() => resources.remove(a));
    expect(answers.map((x) => x.path)).toEqual(['/repo/a.ts']);
    runInAction(() => resources.unshift(a));
    expect(answers.map((x) => x.path)).toEqual(['/repo/a.ts']);

    // The closed file's dialog dismisses itself; only then is the next file asked.
    answers[0].answer.resolve(err('dismissed'));
    await settle();
    expect(answers.map((x) => x.path)).toEqual(['/repo/a.ts', '/repo/b.ts']);
    detach();
  });

  it('dismisses a conflict dialog once its file closes', () => {
    const open = observable.box(true);
    const dismiss = vi.fn();
    const stop = dismissWhenFileCloses(() => open.get(), dismiss);
    expect(dismiss).not.toHaveBeenCalled();

    runInAction(() => open.set(false));
    stop();

    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('dismisses a conflict dialog whose file closed before it mounted', () => {
    const dismiss = vi.fn();
    dismissWhenFileCloses(() => false, dismiss)();
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('opens one dialog per conflict however many panes attach', async () => {
    const { store, prompt } = setup();
    const detachA = store.attachConflictPrompt(prompt);
    const detachB = store.attachConflictPrompt(prompt);

    await store.saveFile('/repo/a.ts');
    detachA();
    await store.saveFile('/repo/b.ts');

    expect(prompt).toHaveBeenCalledExactlyOnceWith('/repo/a.ts', expect.any(Function));
    detachB();
  });
});

// Deleting from the file tree with the real view store, open-file store, panes and file tabs.
// Only the host is faked: the files and editor domains, and the tree's listing.
import { encodeResourceUri } from '@emdash/core/primitives/path/api';
import { err, ok, type Result } from '@emdash/shared';
import { waitFor } from '@emdash/shared/testing';
import { defineContract } from '@emdash/wire/rpc';
import { createTestWire } from '@emdash/wire/testing';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { openFileStore } from '@core/features/editor/api/browser/open-file-store/open-file-store';
import {
  createContentCells,
  exposeWritableContent,
  FakeFacetHandle,
  textContent,
} from '@core/features/editor/api/browser/open-file-store/testing/fakes';
import { EditorViewStore } from '@core/features/editor/api/browser/task-editor/stores/editor-view-store';
import {
  FileTabResource,
  type FilePayload,
} from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { filesWireContract } from '@core/features/files/api';
import type { TaskEditorTreeState } from '@core/features/tasks/contributions/mementos';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import type { TabEntry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import { EditorFileTree } from './editor-file-tree';
import '@emdash/ui/style.css';

const app = vi.hoisted(() => ({
  editorView: undefined as unknown,
  paneLayout: undefined as unknown,
  filesClient: undefined as unknown,
  editorClient: undefined as unknown,
  confirm: vi.fn(),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => ({
    projectId: 'project-1',
    taskId: 'task-1',
    editorView: app.editorView,
    paneLayout: app.paneLayout,
  }),
  useWorkspace: () => ({ path: '/repo', get: () => ({ fileChanges: [] }) }),
  useWorkspaceId: () => 'workspace-1',
}));
vi.mock('@core/features/workbench/api/browser/task-tab-registry', () => ({
  useTabLayout: () => ({ focusedPane: { activeResourceOfKind: () => undefined } }),
}));
vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ value: undefined }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  openModal: vi.fn(),
  useOpenModal: () => app.confirm,
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: () => null },
}));
vi.mock('@core/primitives/view-scopes/react', () => ({
  useViewScope: () => ({ attachRef: () => {} }),
}));
vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => app.filesClient,
}));
vi.mock('@core/features/editor/api/browser/client', () => ({
  getEditorClient: async () => app.editorClient,
}));

const BUFFER = { kind: 'buffer' } as const;
const uriOf = (path: string) => encodeResourceUri(hostFileRefFromNativePath(path));

const FILES = ['/repo/dir/a.ts', '/repo/dir/sub/b.ts', '/repo/dir2/a.ts', '/repo/dir-backup.ts'];
const FOLDERS = ['/repo/dir', '/repo/dir/sub', '/repo/dir2'];

function treeNode(path: string, type: 'file' | 'directory') {
  const parentPath = path.slice(0, path.lastIndexOf('/'));
  return {
    id: path,
    path,
    name: path.slice(parentPath.length + 1),
    parentId: parentPath === '/repo' ? null : parentPath,
    parentPath,
    type,
    isHidden: false,
  };
}

let host: HTMLDivElement;
let root: Root;
let backups: Map<string, string>;
let layout: PaneLayoutStore;
let view: EditorViewStore;
const deleteEntry = vi.fn<(path: string, recursive: boolean) => Promise<Result<void, unknown>>>();
const onBeforeClose = vi.fn(() => false);
const cellFor = createContentCells();

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  // The app-wide store binds its files client once.
  app.filesClient = createTestWire(
    defineContract({ content: filesWireContract.content }),
    { content: exposeWritableContent(cellFor) },
    { validate: 'full' }
  ).client;
  openFileStore.registerBinder({ createHandle: (descriptor) => new FakeFacetHandle(descriptor) });
});

beforeEach(async () => {
  backups = new Map();
  app.editorClient = {
    saveBuffer: async ({ uri, content }: { uri: string; content: string }) => {
      backups.set(uri, content);
    },
    clearBuffer: async ({ uri }: { uri: string }) => {
      backups.delete(uri);
    },
    getBuffer: async ({ uri }: { uri: string }) => {
      const content = backups.get(uri);
      return content === undefined ? null : { content };
    },
    retryFailedClears: async () => true,
  };

  const registry = createTabRegistry([
    {
      kind: 'file',
      resourceKey: (state: FilePayload) => state.path,
      initialize: (entry: TabEntry<FilePayload>) =>
        new FileTabResource(entry.state, { ref: hostFileRefFromNativePath(entry.state.path) }),
      onBeforeClose,
      dispose() {},
      TabBarItem: () => null,
      TabBarItemDragPreview: () => null,
      TabContent: () => null,
    },
  ]);
  const panes = new PaneLayoutStore(registry, { viewId: 'task-1' });
  layout = panes as unknown as PaneLayoutStore;
  for (const path of FILES) panes.open('file', { path });
  // Leaves one tab of the folder in each pane.
  const nested = panes.groups[0].pane.resolvedTabs.find(
    (tab) => (tab.resource as FileTabResource).path === FILES[1]
  )!;
  const split = panes.insertPane(panes.groups[0].paneId, 'left')!;
  panes.moveTab(nested.tabId, panes.groups[1].paneId, split);

  view = new EditorViewStore(layout, 'project-1', 'workspace-1', {
    value: { version: '1', expandedPaths: FOLDERS },
    update: () => {},
  } as unknown as MementoHandle<TaskEditorTreeState>);
  const nodes = [
    ...FOLDERS.map((path) => treeNode(path, 'directory')),
    ...FILES.map((path) => treeNode(path, 'file')),
  ];
  const childrenById = new Map(
    [null, ...FOLDERS].map((id) => [id, nodes.filter((node) => node.parentId === id)])
  );
  view.files = {
    rootPath: '/repo',
    rootNodes: childrenById.get(null),
    childrenById,
    observation: { kind: 'live' },
    isLoading: false,
    directoryErrors: new Map(),
    setExclusions: () => {},
    dispose: () => {},
    deleteEntry,
  } as unknown as NonNullable<EditorViewStore['files']>;
  app.editorView = view;
  app.paneLayout = layout;

  for (const path of FILES) {
    cellFor({ uri: uriOf(path), source: 'disk' }).set(textContent('disk', 'e1'));
    const entry = openFileStore.peek(hostFileRefFromNativePath(path))!;
    await waitFor(() => entry.handleFor(BUFFER) !== undefined);
    entry.handleFor(BUFFER)!.setText(`unsaved ${path}`);
  }
  await openFileStore.flushPendingBackups();
  expect(unsavedPaths()).toEqual(new Set(FILES));
  expect(backedUpPaths()).toEqual(new Set(FILES));

  deleteEntry.mockReset().mockResolvedValue(ok<void>());
  app.confirm.mockReset().mockResolvedValue({ success: true, data: undefined });
  onBeforeClose.mockClear();
  host = document.createElement('div');
  host.style.cssText = 'width: 400px; height: 400px';
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<EditorFileTree />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  view.dispose();
  layout.dispose();
  openFileStore.discardAllDirty();
});

const byUri = new Map(FILES.map((path) => [uriOf(path) as string, path]));
const unsavedPaths = () =>
  new Set(openFileStore.dirtyEntries().map((entry) => byUri.get(entry.uri)));
const backedUpPaths = () => new Set([...backups.keys()].map((uri) => byUri.get(uri)));

/** The tabs, unsaved files and backups all agree on what is left. */
async function expectLeft(paths: string[]) {
  const expected = new Set(paths);
  await vi.waitFor(() => {
    expect(new Set(view.openFilePaths)).toEqual(expected);
    expect(unsavedPaths()).toEqual(expected);
    expect(backedUpPaths()).toEqual(expected);
  });
  // The delete must not go through the "unsaved changes" question of a user-closed tab.
  expect(onBeforeClose).not.toHaveBeenCalled();
}

const row = (name: string, index = 0) => page.getByText(name, { exact: true }).nth(index);

async function chooseDelete(name: string, index = 0) {
  await row(name, index).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await vi.waitFor(() => expect(app.confirm).toHaveBeenCalledOnce());
}

it('discards and closes a deleted file and nothing else', async () => {
  await chooseDelete('dir-backup.ts');
  await expectLeft(FILES.filter((path) => path !== '/repo/dir-backup.ts'));
  expect(deleteEntry).toHaveBeenCalledExactlyOnceWith('/repo/dir-backup.ts', false);
});

it('discards and closes everything below a deleted folder, in both panes', async () => {
  await chooseDelete('dir');
  await expectLeft(['/repo/dir2/a.ts', '/repo/dir-backup.ts']);
  expect(deleteEntry).toHaveBeenCalledExactlyOnceWith('/repo/dir', true);
});

it('cleans up the items already deleted when a later one fails', async () => {
  deleteEntry
    .mockResolvedValueOnce(ok<void>())
    .mockResolvedValueOnce(err({ type: 'fs_error', message: 'Permission denied' }));
  await row('dir').click();
  await row('dir-backup.ts').click({ modifiers: ['ControlOrMeta'] });
  await chooseDelete('dir-backup.ts');

  await vi.waitFor(() => expect(deleteEntry).toHaveBeenCalledTimes(2));
  const [first, second] = deleteEntry.mock.calls.map(([path]) => path);
  expect(new Set([first, second])).toEqual(new Set(['/repo/dir', '/repo/dir-backup.ts']));
  await expectLeft(FILES.filter((path) => path !== first && !path.startsWith(`${first}/`)));
});

it('keeps everything when the confirmation is cancelled', async () => {
  app.confirm.mockResolvedValue({ success: false });
  await chooseDelete('dir');
  await act(async () => {});
  expect(deleteEntry).not.toHaveBeenCalled();
  await expectLeft(FILES);
});

it('keeps everything when the delete fails', async () => {
  deleteEntry.mockResolvedValue(err({ type: 'fs_error', message: 'Permission denied' }));
  await chooseDelete('dir');
  await vi.waitFor(() => expect(deleteEntry).toHaveBeenCalledOnce());
  await act(async () => {});
  await expectLeft(FILES);
});

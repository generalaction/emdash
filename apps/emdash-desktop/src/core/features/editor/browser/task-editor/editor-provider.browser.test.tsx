import { observable } from 'mobx';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/editor/editor.worker?worker';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { EditorProvider, useEditorContext } from './editor-provider';

const runtime = vi.hoisted(() => ({
  finishLoading: () => {},
  setTheme: vi.fn(),
  attach: vi.fn(),
  detach: vi.fn(),
  attachScope: vi.fn(),
  activeFile: undefined as unknown,
}));

vi.mock('../monaco/monaco-bootstrap', () => ({
  monacoBootstrap: {
    getMonaco: () => null,
    init: () =>
      new Promise<typeof monaco>((resolve) => {
        runtime.finishLoading = () => resolve(monaco);
      }),
    setTheme: runtime.setTheme,
  },
}));
vi.mock('../monaco/install-monaco-facet-binder', () => ({
  installMonacoFacetBinder: () => ({ attach: runtime.attach, detach: runtime.detach }),
}));
vi.mock('../lsp/language-services', () => ({ getLanguageServices: () => undefined }));
vi.mock('./pane-selectors', () => ({ activeFileResource: () => runtime.activeFile }));
vi.mock('@core/features/tasks/api/browser/hooks/use-is-active-task', () => ({
  useIsActiveTask: () => true,
}));
vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project-1', taskId: 'task-1' }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => ({
    focusedRegion: 'main',
    setFocusedRegion: vi.fn(),
    paneLayout: { activePaneId: 'pane-1', setActiveGroup: vi.fn() },
    editorView: { attachConflictPrompt: () => () => {} },
  }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => vi.fn() }));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: () => null },
}));
vi.mock('@core/primitives/theme/browser', () => ({
  useTheme: () => ({ effectiveTheme: 'dark' }),
}));
vi.mock('@core/primitives/view-scopes/react', () => {
  const instance = { attachRef: runtime.attachScope, setFocusDelegate: vi.fn() };
  return {
    useViewScope: () => ({ instance }),
    ViewScopeInstanceProvider: ({ children }: { children: ReactNode }) => children,
  };
});
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({ paneId: 'pane-1', pane: {} }),
}));

self.MonacoEnvironment = { getWorker: () => new editorWorker() };

function EditorHost() {
  const { setEditorHost } = useEditorContext();
  return <div ref={setEditorHost} style={{ width: 600, height: 300 }} />;
}

let host: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(async () => {
  vi.clearAllMocks();
  const handle = observable.box({}, { deep: false });
  runtime.activeFile = {
    ref: hostFileRefFromNativePath('/repo/a.ts'),
    entry: { handleFor: () => handle.get() },
  };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <EditorProvider>
        <EditorHost />
      </EditorProvider>
    )
  );
});

afterEach(() => host.remove());

it('creates the editor once Monaco finishes loading', async () => {
  expect(host.querySelector('.monaco-editor')).toBeNull();

  await act(async () => runtime.finishLoading());

  await expect.poll(() => host.querySelector('.monaco-editor')).not.toBeNull();
  // The file that was waiting is attached to the new editor, with the app theme and pane scope.
  expect(runtime.attach).toHaveBeenCalledOnce();
  expect(runtime.setTheme).toHaveBeenCalledWith('dark');
  expect(runtime.attachScope).toHaveBeenCalledWith(expect.any(HTMLElement));
  await act(async () => root.unmount());
  expect(runtime.detach).toHaveBeenCalledOnce();
});

it('creates no editor for a pane closed while Monaco was loading', async () => {
  const create = vi.spyOn(monaco.editor, 'create');
  await act(async () => root.unmount());

  await act(async () => runtime.finishLoading());

  expect(create).not.toHaveBeenCalled();
  create.mockRestore();
});

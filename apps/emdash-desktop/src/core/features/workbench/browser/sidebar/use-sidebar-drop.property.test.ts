// @vitest-environment jsdom

import fc from 'fast-check';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSidebarDrop } from './use-sidebar-drop';

// Law: dropping N folders on the sidebar, whatever order their inspect / create calls settle in,
// navigates exactly once to the first folder *in drop order* that became a project (never when
// none did), raises one error toast per folder that could not be inspected, was not a directory
// or threw, and announces "Projects added" iff more than one project was added.
//
// Guards 6f527374c9 (PR#1884), all three parts: the drop navigated to the last added project
// instead of the first; a folder whose add threw was only logged, not toasted; and adding several
// projects was not announced.

type Outcome = 'added' | 'inspect-error' | 'not-directory' | 'throws' | 'not-created';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  inspectProjectPath: vi.fn(),
  createProject: vi.fn(),
}));

vi.mock('@emdash/ui/react/primitives', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@core/features/projects/api/browser/client', () => ({
  getProjectsWireClient: async () => ({ inspectProjectPath: mocks.inspectProjectPath }),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectManagerStore: () => ({ createProject: mocks.createProject }),
}));
vi.mock('@core/features/projects/contributions/views', () => ({
  projectViewDef: (params: { projectId: string }) => ({ viewId: 'project', params }),
}));
vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: mocks.navigate }),
}));
vi.mock('@core/primitives/drag-files/browser/drag-files', () => ({
  hasDraggedFiles: () => true,
  getDraggedFilePaths: (dataTransfer: { paths: string[] }) => dataTransfer.paths,
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { error: () => {} } }));

const outcome = fc.constantFrom<Outcome>(
  'added',
  'added',
  'inspect-error',
  'not-directory',
  'throws',
  'not-created'
);

async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('useSidebarDrop', () => {
  it('navigates to the first added folder in drop order and reports every failure', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(outcome, { minLength: 1, maxLength: 6 }),
        fc.scheduler(),
        async (outcomes, s) => {
          mocks.navigate.mockReset();
          mocks.toast.mockReset();
          mocks.toast.error.mockReset();
          const outcomeByPath = new Map(outcomes.map((o, i) => [`/drop/folder-${i}`, o]));
          mocks.inspectProjectPath.mockImplementation(({ path }: { path: string }) => {
            const o = outcomeByPath.get(path);
            return s.schedule(
              Promise.resolve(
                o === 'inspect-error'
                  ? { error: { message: 'boom' } }
                  : { isDirectory: o !== 'not-directory' }
              ),
              `inspect ${path}`
            );
          });
          mocks.createProject.mockImplementation((_type: unknown, data: { path: string }) => {
            const o = outcomeByPath.get(data.path);
            if (o === 'throws')
              return s.schedule(Promise.reject(new Error('fail')), `create ${data.path}`);
            return s.schedule(
              Promise.resolve(o === 'added' ? `project-${data.path}` : undefined),
              `create ${data.path}`
            );
          });

          let hook: ReturnType<typeof useSidebarDrop> | null = null;
          function Probe() {
            hook = useSidebarDrop();
            return null;
          }
          const container = document.createElement('div');
          const root = createRoot(container);
          act(() => root.render(createElement(Probe)));

          const paths = [...outcomeByPath.keys()];
          act(() => {
            hook?.onDrop({
              preventDefault() {},
              dataTransfer: { paths },
            } as unknown as React.DragEvent);
          });
          await flushMicrotasks();
          while (s.count() > 0) {
            await s.waitOne();
            await flushMicrotasks();
          }
          await flushMicrotasks();
          act(() => root.unmount());

          const added = paths.filter((p) => outcomeByPath.get(p) === 'added');
          const failed = paths.filter((p) =>
            ['inspect-error', 'not-directory', 'throws'].includes(outcomeByPath.get(p) ?? '')
          );
          if (added.length > 0) {
            expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({
              viewId: 'project',
              params: { projectId: `project-${added[0]}` },
            });
          } else {
            expect(mocks.navigate).not.toHaveBeenCalled();
          }
          expect(mocks.toast.error).toHaveBeenCalledTimes(failed.length);
          expect(mocks.toast).toHaveBeenCalledTimes(added.length > 1 ? 1 : 0);
        }
      )
    );
  });
});

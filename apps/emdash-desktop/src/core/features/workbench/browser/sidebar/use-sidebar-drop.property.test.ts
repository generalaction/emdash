// @vitest-environment jsdom

import { deferred } from '@emdash/shared/testing';
import fc from 'fast-check';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSidebarDrop } from './use-sidebar-drop';

// Law: dropping N folders on the sidebar, whatever order their inspect / create calls settle in,
// navigates exactly once to the first folder *in drop order* that became a project (never when
// none did), raises one "Cannot add project" toast per folder that could not be inspected, was not
// a directory or failed to register, and announces "Projects added" with
// the number of added projects iff more than one project was added.
//
// Guards 6f527374c9 (PR#1884), all three parts: the drop navigated to the last added project
// instead of the first; a folder whose add threw was only logged, not toasted; and adding several
// projects was not announced.

type Outcome =
  | 'added'
  | 'existing'
  | 'choose'
  | 'inspect-error'
  | 'not-directory'
  | 'throws'
  | 'not-created';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  openAddProject: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  inspectProjectPath: vi.fn(),
  createProject: vi.fn(),
}));

vi.mock('@emdash/ui/react/primitives', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => mocks.openAddProject }));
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
  'existing',
  'choose',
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
  it('presents two rapid drops in order even if the second inspection finishes first', async () => {
    const firstInspection = deferred<unknown>();
    const firstDialog = deferred<void>();
    const inside = { isDirectory: true, isGitRepo: true, enclosingRepository: { path: '/repo' } };
    mocks.openAddProject.mockReset().mockReturnValueOnce(firstDialog.promise);
    mocks.inspectProjectPath
      .mockReset()
      .mockReturnValueOnce(firstInspection.promise)
      .mockResolvedValue(inside);
    let hook!: ReturnType<typeof useSidebarDrop>;
    function Probe() {
      hook = useSidebarDrop();
      return null;
    }
    const root = createRoot(document.createElement('div'));
    act(() => root.render(createElement(Probe)));
    const drop = (name: string) =>
      hook.onDrop({
        preventDefault() {},
        dataTransfer: { paths: [`/repo/${name}`] },
      } as unknown as React.DragEvent);
    try {
      act(() => {
        drop('first');
        drop('second');
      });
      await flushMicrotasks();
      expect(mocks.openAddProject).not.toHaveBeenCalled();
      firstInspection.resolve(inside);
      await flushMicrotasks();
      expect(mocks.openAddProject).toHaveBeenCalledExactlyOnceWith({ initialPath: '/repo/first' });
      firstDialog.resolve();
      await flushMicrotasks();
      expect(mocks.openAddProject.mock.calls).toEqual([
        [{ initialPath: '/repo/first' }],
        [{ initialPath: '/repo/second' }],
      ]);
    } finally {
      firstDialog.resolve();
      act(() => root.unmount());
    }
  });
  it('navigates to the first added folder in drop order and reports every failure', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(outcome, { minLength: 1, maxLength: 6 }),
        fc.scheduler(),
        async (outcomes, s) => {
          mocks.navigate.mockReset();
          mocks.openAddProject.mockClear();
          mocks.createProject.mockClear();
          mocks.toast.mockReset();
          mocks.toast.error.mockReset();
          const outcomeByPath = new Map(outcomes.map((o, i) => [`/drop/folder-${i}`, o]));
          mocks.inspectProjectPath.mockImplementation(({ path }: { path: string }) => {
            const o = outcomeByPath.get(path);
            return s.schedule(
              Promise.resolve(
                o === 'inspect-error'
                  ? { error: { message: 'boom' } }
                  : {
                      isDirectory: o !== 'not-directory',
                      isGitRepo: o === 'existing' || o === 'choose',
                      existingProject: o === 'existing' ? { id: `project-${path}` } : undefined,
                      enclosingRepository:
                        o === 'choose' ? { path: '/drop', hasTrackedFiles: true } : undefined,
                    }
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

          const added = paths.filter(
            (p) => outcomeByPath.get(p) === 'added' || outcomeByPath.get(p) === 'existing'
          );
          const choices = paths.filter((p) => outcomeByPath.get(p) === 'choose');
          expect(mocks.openAddProject.mock.calls).toEqual(
            choices.map((initialPath) => [{ initialPath }])
          );
          for (const path of choices) {
            expect(mocks.createProject).not.toHaveBeenCalledWith(
              expect.anything(),
              expect.objectContaining({ path })
            );
          }
          const expectedErrors = paths.flatMap((p) => {
            const name = p.slice(p.lastIndexOf('/') + 1);
            switch (outcomeByPath.get(p)) {
              case 'inspect-error':
                return [`Could not inspect ${name}: boom`];
              case 'not-directory':
                return ['Drop a folder to add it as a project.'];
              case 'not-created':
              case 'throws':
                return [`Failed to add ${name} as a project.`];
              default:
                return [];
            }
          });
          if (added.length > 0) {
            expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({
              viewId: 'project',
              params: { projectId: `project-${added[0]}` },
            });
          } else {
            expect(mocks.navigate).not.toHaveBeenCalled();
          }
          // Failure toasts settle in any order, so compare them as a sorted multiset.
          const errorCalls = mocks.toast.error.mock.calls as [string, { description: string }][];
          expect(errorCalls.map(([title]) => title)).toEqual(
            expectedErrors.map(() => 'Cannot add project')
          );
          expect(errorCalls.map(([, opts]) => opts.description).sort()).toEqual(
            [...expectedErrors].sort()
          );
          if (added.length > 1) {
            expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('Projects added', {
              description: `${added.length} projects added.`,
            });
          } else {
            expect(mocks.toast).not.toHaveBeenCalled();
          }
        }
      )
    );
  });
});

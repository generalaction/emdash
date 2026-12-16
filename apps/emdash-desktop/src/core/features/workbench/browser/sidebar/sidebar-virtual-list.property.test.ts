// @vitest-environment jsdom

import type * as Sortable from '@dnd-kit/sortable';
import fc from 'fast-check';
import { makeAutoObservable, runInAction } from 'mobx';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarVirtualList } from './sidebar-virtual-list';

// Laws for the sidebar's virtual list, driven through the DndContext / virtualizer callbacks the
// component hands to @dnd-kit and @tanstack/react-virtual (both replaced by recorders here):
//
// 1. Drop placement. Rows slide while dragging, and the dragged row takes the place of the row
//    it is dropped on, as the sliding rows show: among the project's own tasks for a task
//    drag, among projects for a project drag (which folds the list to its project rows, see
//    `beginDragFold`). Where in the row the pointer is makes no difference. Dropping back where
//    it started changes nothing. (No project groups here; group drops have their own tests.)
// 2. Auto-scroll. That result does not depend on how far the list scrolled between drag start
//    and drop: dnd-kit's `delta` includes the scroll, while `over.rect` is in viewport space.
// 3. Scroll to active. The list scrolls the active project/task row into view when the
//    navigation target (or the active task's project expansion) changes, to that row's index,
//    and never because rows were added, removed or other projects toggled.
//
// Guards:
// - 2bb537f263 (PR#1996): drops over task rows did nothing for a project drag. Task rows are now
//   folded away while a project is dragged; the drop lands on the project rows that remain.
// - 74af9fc3bc (PR#3170): after the list auto-scrolled during a drag the task dropped one slot
//   off. The drop no longer depends on the pointer, but law 2 still checks it.
// - 2e92f7c227 (PR#1965): deleting an unrelated task yanked the sidebar back to the active row.

const ROW = 32;
const LIST_TOP = 100;

type Row =
  | { kind: 'project'; projectId: string }
  | { kind: 'task'; projectId: string; taskId: string };

const h = vi.hoisted(() => ({
  store: null as unknown,
  nav: null as unknown as {
    view: 'task' | 'project' | 'home';
    params: Record<string, string>;
  },
  dndProps: null as null | Record<string, (event: unknown) => void>,
  scrollToIndex: null as unknown as ReturnType<typeof vi.fn<(...args: unknown[]) => void>>,
}));

vi.mock('@dnd-kit/core', async () => {
  const { createElement: el, Fragment } = await import('react');
  return {
    DndContext: (props: { children: React.ReactNode } & Record<string, unknown>) => {
      h.dndProps = props as unknown as Record<string, (event: unknown) => void>;
      return el(Fragment, null, props.children);
    },
    DragOverlay: ({ children }: { children: React.ReactNode }) =>
      el('div', { 'data-overlay': '' }, children),
    MeasuringStrategy: { Always: 0 },
    PointerSensor: class {},
    pointerWithin: () => [],
    closestCenter: () => [],
    useDndContext: () => ({ active: null, over: null }),
    useSensor: () => null,
    useSensors: () => [],
  };
});
vi.mock('@dnd-kit/sortable', async (importOriginal) => {
  const actual = await importOriginal<typeof Sortable>();
  return {
    arrayMove: actual.arrayMove,
    SortableContext: ({ children }: { children: React.ReactNode }) => children,
    useSortable: () => ({
      setNodeRef: () => {},
      transform: null,
      transition: undefined,
      isDragging: false,
      listeners: {},
    }),
    verticalListSortingStrategy: null,
  };
});
vi.mock('@dnd-kit/utilities', () => ({ CSS: { Transform: { toString: () => undefined } } }));
vi.mock('@tanstack/react-virtual', () => {
  const virtualizer = {
    getVirtualItems: () => [],
    getTotalSize: () => 0,
    scrollToIndex: (...args: unknown[]) => h.scrollToIndex(...args),
  };
  return { useVirtualizer: () => virtualizer };
});
vi.mock('@core/features/workbench/contributions/browser/app-stores', () => ({
  getSidebarStore: () => h.store,
}));
vi.mock('@core/features/workbench/browser/sidebar/sidebar-store', () => ({}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskStore: () => undefined,
}));
vi.mock('@core/features/projects/contributions/views', () => ({
  projectViewDef: { id: 'project' },
}));
vi.mock('@core/features/tasks/contributions/views', () => ({ taskViewDef: { id: 'task' } }));
vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useWorkspaceSlots: () => ({ currentView: h.nav.view }),
  useViewParams: (def: { id: string }) => (h.nav.view === def.id ? h.nav.params : undefined),
}));
vi.mock('./project-item', () => ({ SidebarProjectItem: () => null }));
vi.mock('./task-item', () => ({ SidebarTaskItem: () => null }));

// ── A minimal observable sidebar store: projects in order, each with ordered tasks ──────────

class FakeSidebarStore {
  projects: { id: string; tasks: string[]; expanded: boolean }[];
  isDragFolded = false;
  readonly projectGroups: never[] = [];
  constructor(projects: { id: string; tasks: string[]; expanded: boolean }[]) {
    this.projects = projects;
    makeAutoObservable(this, {}, { autoBind: true });
  }
  get sidebarRows(): Row[] {
    return this.projects.flatMap((p) => [
      { kind: 'project' as const, projectId: p.id },
      ...(p.expanded && !this.isDragFolded
        ? p.tasks.map((taskId) => ({ kind: 'task' as const, projectId: p.id, taskId }))
        : []),
    ]);
  }
  get projectSections() {
    return [{ group: null, projectIds: this.projects.map((p) => p.id) }];
  }
  groupIdForProject(): string | undefined {
    return undefined;
  }
  isGroupCollapsed(): boolean {
    return false;
  }
  beginDragFold() {
    this.isDragFolded = true;
  }
  endDragFold() {
    this.isDragFolded = false;
  }
  openGroupWhileDragging() {}
  moveGroupTo() {}
  placeProject(projectId: string, groupId: string | null, index: number) {
    expect(groupId).toBeNull();
    const ids = this.projects.map((p) => p.id).filter((id) => id !== projectId);
    ids.splice(index, 0, projectId);
    this.setProjectOrder(ids);
  }
  get orderedProjects() {
    return this.projects.map((p) => ({ state: 'unregistered', id: p.id }));
  }
  get expandedProjectIds(): ReadonlySet<string> {
    return new Set(this.projects.filter((p) => p.expanded).map((p) => p.id));
  }
  setProjectOrder(ids: string[]) {
    this.projects = ids.map((id) => {
      const project = this.projects.find((p) => p.id === id);
      if (!project) throw new Error(`unknown project ${id}`);
      return project;
    });
  }
  setTaskOrder(projectId: string, ids: string[]) {
    const project = this.projects.find((p) => p.id === projectId);
    if (!project) throw new Error(`unknown project ${projectId}`);
    expect([...ids].sort()).toEqual([...project.tasks].sort());
    project.tasks = ids;
  }
  orderSnapshot() {
    return this.projects.map((p) => `${p.id}[${p.tasks.join(',')}]`);
  }
}

const projectsArb = fc
  .array(fc.record({ taskCount: fc.nat({ max: 4 }), expanded: fc.boolean() }), {
    minLength: 1,
    maxLength: 4,
  })
  .map((specs) =>
    specs.map((spec, i) => ({
      id: `p${i}`,
      tasks: Array.from({ length: spec.taskCount }, (_, j) => `t${i}.${j}`),
      expanded: spec.expanded,
    }))
  );

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let scrollTop = 0;

function mount(store: FakeSidebarStore) {
  h.store = store;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(createElement(SidebarVirtualList)));
  const scroller = container.querySelector<HTMLElement>('.overflow-y-auto');
  if (!scroller) throw new Error('scroll container not rendered');
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => scrollTop });
}

function unmount() {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.nav = makeAutoObservable({ view: 'home' as 'task' | 'project' | 'home', params: {} });
  h.scrollToIndex = vi.fn();
  scrollTop = 0;
});

afterEach(unmount);

// ── Laws 1 and 2: drop placement, with and without auto-scroll ──────────────────────────────

const dndId = (row: Row) =>
  row.kind === 'project' ? `proj::${row.projectId}` : `task::${row.projectId}::${row.taskId}`;

type DragCase = {
  projects: { id: string; tasks: string[]; expanded: boolean }[];
  activeIndex: number;
  overIndex: number;
  /** Pointer offset inside the over row; never the exact midpoint. Must not matter. */
  offsetInRow: number;
  scrolls: number[];
};

function dragCase(withScroll: boolean): fc.Arbitrary<DragCase> {
  return projectsArb
    .chain((projects) => {
      const rows = new FakeSidebarStore(structuredClone(projects)).sidebarRows;
      const pairs: [number, number][] = [];
      rows.forEach((active, a) =>
        rows.forEach((over, o) => {
          if (a === o) return;
          if (active.kind === 'project' && over.kind !== 'project') return;
          if (
            active.kind === 'task' &&
            (over.kind !== 'task' || over.projectId !== active.projectId)
          )
            return;
          pairs.push([a, o]);
        })
      );
      if (pairs.length === 0) return fc.constant(null);
      return fc.record({
        projects: fc.constant(projects),
        pair: fc.constantFrom(...pairs),
        offsetInRow: fc.integer({ min: 1, max: ROW - 1 }).filter((y) => y !== ROW / 2),
        scrolls: withScroll
          ? fc.array(fc.integer({ min: 0, max: 8 * ROW }), { minLength: 2, maxLength: 4 })
          : fc.constant<number[]>([0, 0]),
      });
    })
    .filter((c): c is NonNullable<typeof c> => c !== null)
    .map(({ projects, pair, offsetInRow, scrolls }) => ({
      projects,
      activeIndex: pair[0],
      overIndex: pair[1],
      offsetInRow,
      scrolls,
    }));
}

function expectedOrder(c: DragCase): string[] {
  const store = new FakeSidebarStore(structuredClone(c.projects));
  const rows = store.sidebarRows;
  const active = rows[c.activeIndex];
  if (active.kind === 'project') {
    const over = rows[c.overIndex] as Extract<Row, { kind: 'project' }>;
    const ids = store.projects.map((p) => p.id).filter((id) => id !== active.projectId);
    const to = store.projects.findIndex((p) => p.id === over.projectId);
    ids.splice(to, 0, active.projectId);
    runInAction(() => store.setProjectOrder(ids));
  } else {
    const over = rows[c.overIndex] as Extract<Row, { kind: 'task' }>;
    const tasks = store.projects.find((p) => p.id === active.projectId)!.tasks;
    const ids = tasks.filter((id) => id !== active.taskId);
    ids.splice(tasks.indexOf(over.taskId), 0, active.taskId);
    runInAction(() => store.setTaskOrder(active.projectId, ids));
  }
  return store.orderSnapshot();
}

function runDrag(c: DragCase): string[] {
  const store = new FakeSidebarStore(structuredClone(c.projects));
  const rows = store.sidebarRows;
  scrollTop = c.scrolls[0];
  mount(store);
  const viewportTop = (index: number) => LIST_TOP + index * ROW - scrollTop;
  try {
    return dragAndDrop(c, store, rows, viewportTop);
  } finally {
    unmount();
  }
}

function dragAndDrop(
  c: DragCase,
  store: FakeSidebarStore,
  rows: Row[],
  viewportTop: (index: number) => number
): string[] {
  const active = rows[c.activeIndex];
  const over = rows[c.overIndex];
  const startY = viewportTop(c.activeIndex) + ROW / 2;
  const startScroll = scrollTop;
  act(() =>
    h.dndProps?.onDragStart({ active: { id: dndId(active) }, activatorEvent: { clientY: startY } })
  );
  // The pointer ends over the target row; intermediate moves happen at other scroll offsets.
  for (const scroll of c.scrolls.slice(1)) {
    scrollTop = scroll;
    const pointerY = viewportTop(c.overIndex) + c.offsetInRow;
    act(() =>
      h.dndProps?.onDragMove({ delta: { x: 0, y: pointerY - startY + (scrollTop - startScroll) } })
    );
  }
  act(() =>
    h.dndProps?.onDragEnd({
      active: { id: dndId(active), rect: { current: { translated: null } } },
      over: {
        id: dndId(over),
        rect: { top: viewportTop(c.overIndex), height: ROW, left: 0, width: 200 },
      },
    })
  );
  return store.orderSnapshot();
}

// Each run mounts the list; at high run counts these exceed Vitest's default timeout.
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = {
  interruptAfterTimeLimit: Math.floor(timeout * 0.8),
  markInterruptAsFailure: true,
};

describe('SidebarVirtualList drag and drop', () => {
  it(
    'drops a project or task in the place of the row under the pointer',
    () => {
      fc.assert(
        fc.property(dragCase(false), (c) => {
          expect(runDrag(c)).toEqual(expectedOrder(c));
        }),
        interrupt
      );
    },
    timeout
  );

  it(
    'places the drop the same way however far the list auto-scrolled during the drag',
    () => {
      fc.assert(
        fc.property(dragCase(true), (c) => {
          expect(runDrag(c)).toEqual(expectedOrder(c));
        }),
        interrupt
      );
    },
    timeout
  );
});

// ── Law 3: scroll-to-active only on navigation / active expansion changes ──────────────────

type Target =
  | { view: 'task'; projectId: string; taskId: string }
  | { view: 'project'; projectId: string };

interface ScrollModel {
  store: FakeSidebarStore;
  nextTask: number;
}

function activeKey(store: FakeSidebarStore) {
  const nav = h.nav;
  const expanded =
    nav.view === 'task' && nav.params.projectId
      ? store.expandedProjectIds.has(nav.params.projectId)
      : null;
  return JSON.stringify([nav.view, nav.params, expanded]);
}

function activeRowIndex(store: FakeSidebarStore): number {
  const nav = h.nav;
  if (nav.view === 'task') {
    return store.sidebarRows.findIndex(
      (r) =>
        r.kind === 'task' && r.projectId === nav.params.projectId && r.taskId === nav.params.taskId
    );
  }
  if (nav.view === 'project') {
    return store.sidebarRows.findIndex(
      (r) => r.kind === 'project' && r.projectId === nav.params.projectId
    );
  }
  return -1;
}

abstract class ScrollCommand implements fc.Command<ScrollModel, FakeSidebarStore> {
  abstract apply(model: ScrollModel): void;
  abstract toString(): string;
  check() {
    return true;
  }
  run(model: ScrollModel) {
    const before = activeKey(model.store);
    h.scrollToIndex.mockClear();
    act(() => runInAction(() => this.apply(model)));
    const after = activeKey(model.store);
    const index = activeRowIndex(model.store);
    if (before !== after && index >= 0) {
      expect(h.scrollToIndex).toHaveBeenCalledExactlyOnceWith(index, { align: 'auto' });
    } else {
      expect(h.scrollToIndex).not.toHaveBeenCalled();
    }
  }
}

class Navigate extends ScrollCommand {
  constructor(
    readonly pick: number,
    readonly toTask: boolean
  ) {
    super();
  }
  apply(model: ScrollModel) {
    const projects = model.store.projects;
    const project = projects[this.pick % projects.length];
    const target: Target =
      this.toTask && project.tasks.length > 0
        ? {
            view: 'task',
            projectId: project.id,
            taskId: project.tasks[this.pick % project.tasks.length],
          }
        : { view: 'project', projectId: project.id };
    const { view, ...params } = target;
    h.nav.view = view;
    h.nav.params = params;
  }
  toString() {
    return `navigate(${this.pick}, ${this.toTask ? 'task' : 'project'})`;
  }
}

class AddTask extends ScrollCommand {
  constructor(
    readonly pick: number,
    readonly atTop: boolean
  ) {
    super();
  }
  apply(model: ScrollModel) {
    const project = model.store.projects[this.pick % model.store.projects.length];
    const id = `new${model.nextTask++}`;
    project.tasks = this.atTop ? [id, ...project.tasks] : [...project.tasks, id];
  }
  toString() {
    return `addTask(${this.pick}, ${this.atTop ? 'top' : 'bottom'})`;
  }
}

class RemoveTask extends ScrollCommand {
  constructor(readonly pick: number) {
    super();
  }
  apply(model: ScrollModel) {
    const candidates = model.store.projects.flatMap((p) =>
      p.tasks
        .filter((t) => !(h.nav.view === 'task' && h.nav.params.taskId === t))
        .map((t) => ({ p, t }))
    );
    if (candidates.length === 0) return;
    const { p, t } = candidates[this.pick % candidates.length];
    p.tasks = p.tasks.filter((x) => x !== t);
  }
  toString() {
    return `removeInactiveTask(${this.pick})`;
  }
}

class ToggleExpanded extends ScrollCommand {
  constructor(readonly pick: number) {
    super();
  }
  apply(model: ScrollModel) {
    const project = model.store.projects[this.pick % model.store.projects.length];
    project.expanded = !project.expanded;
  }
  toString() {
    return `toggleExpanded(${this.pick})`;
  }
}

describe('SidebarVirtualList scroll to active', () => {
  it(
    'scrolls only when the navigation target or its project expansion changes',
    () => {
      const pick = fc.nat({ max: 20 });
      fc.assert(
        fc.property(
          projectsArb,
          fc.commands(
            [
              fc.tuple(pick, fc.boolean()).map(([p, t]) => new Navigate(p, t)),
              fc.tuple(pick, fc.boolean()).map(([p, t]) => new AddTask(p, t)),
              pick.map((p) => new RemoveTask(p)),
              pick.map((p) => new ToggleExpanded(p)),
            ],
            { maxCommands: 15 }
          ),
          (projects, cmds) => {
            runInAction(() => {
              h.nav.view = 'home';
              h.nav.params = {};
            });
            const store = new FakeSidebarStore(structuredClone(projects));
            mount(store);
            try {
              fc.modelRun(() => ({ model: { store, nextTask: 0 }, real: store }), cmds);
            } finally {
              // A failing run must not leave a list mounted that reacts to later navigation.
              unmount();
            }
          }
        ),
        interrupt
      );
    },
    timeout
  );
});

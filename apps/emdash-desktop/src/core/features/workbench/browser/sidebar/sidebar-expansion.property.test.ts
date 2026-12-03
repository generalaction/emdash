// Law (model-based): for every sequence of user toggles and task navigations, only user toggles
// change the persisted expansion; a user-initiated task traversal (direct or history) reveals its
// project for the session only; startup restore, view-sourced and refinement navigations and pinned
// tasks reveal nothing; a toggle flips what is shown and collapses a revealed project.
//
// Guards: 097e855a23 (#3029) navigation reveals no longer persist the expansion, and toggling a
//   revealed project collapses it (the revealProject and toggleProjectExpanded parts; the removed
//   task-count auto-expand reaction is not exercised)
// Guards: c4e4c72190 (#3029) only direct and history traversals reveal a task's project (the
//   source filter in taskProjectRevealTarget)
import { createEmitter } from '@emdash/shared';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import {
  workbenchSidebarMemento,
  type WorkbenchSidebarState,
} from '@core/features/workbench/contributions/mementos';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import type { NavigationEvent } from '@core/primitives/navigation/browser/navigation-store';
import { SidebarNavigationController } from './sidebar-navigation';
import { SidebarStore } from './sidebar-store';

vi.mock('@core/features/conversations/browser/acp/acp-chat-store', () => ({
  AcpChatStore: class {
    conversationId = '';
    dispose() {}
    bootstrap() {}
  },
}));
vi.mock('@core/features/conversations/browser/acp/acp-chat-panel', () => ({
  AcpChatPanel: () => null,
}));

type SidebarProjectManager = ConstructorParameters<typeof SidebarStore>[0];

function mementoHandle(initial: WorkbenchSidebarState): MementoHandle<WorkbenchSidebarState> {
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
    autoPersist: () =>
      (() => {}) as ReturnType<MementoHandle<WorkbenchSidebarState>['autoPersist']>,
    dispose: async () => {},
  };
}

const PROJECTS = ['p1', 'p2', 'p3'];
const PINNED_TASK = 'pinned-task';

interface Real {
  store: SidebarStore;
  handle: MementoHandle<WorkbenchSidebarState>;
  navigate: (event: NavigationEvent) => void;
}

/** What the user chose (persisted) and what navigation revealed for this session only. */
interface Model {
  persisted: Set<string>;
  revealed: Set<string>;
}

function check(model: Model, real: Real): void {
  expect([...real.store.expandedProjectIds].sort()).toEqual(
    [...new Set([...model.persisted, ...model.revealed])].sort()
  );
  expect([...real.handle.value.expandedProjectIds].sort()).toEqual([...model.persisted].sort());
}

class ToggleCommand implements fc.Command<Model, Real> {
  constructor(readonly projectId: string) {}
  check = () => true;
  run(model: Model, real: Real): void {
    const wasExpanded = real.store.expandedProjectIds.has(this.projectId);
    real.store.toggleProjectExpanded(this.projectId);
    expect(real.store.expandedProjectIds.has(this.projectId)).toBe(!wasExpanded);
    if (model.persisted.has(this.projectId) || model.revealed.has(this.projectId)) {
      model.persisted.delete(this.projectId);
      model.revealed.delete(this.projectId);
    } else {
      model.persisted.add(this.projectId);
    }
    check(model, real);
  }
  toString = () => `toggle(${this.projectId})`;
}

class NavigateCommand implements fc.Command<Model, Real> {
  constructor(
    readonly kind: NavigationEvent['kind'],
    readonly source: NavigationEvent['source'],
    readonly projectId: string,
    readonly pinned: boolean
  ) {}
  check = () => true;
  run(model: Model, real: Real): void {
    const taskId = this.pinned ? PINNED_TASK : 'task';
    real.navigate({
      from: undefined,
      to: taskViewDef({ projectId: this.projectId, taskId }),
      kind: this.kind,
      source: this.source,
    });
    const reveals =
      this.kind === 'traversal' &&
      (this.source === 'direct' || this.source === 'history') &&
      !this.pinned;
    if (reveals) {
      expect(real.store.expandedProjectIds.has(this.projectId)).toBe(true);
      if (!model.persisted.has(this.projectId)) model.revealed.add(this.projectId);
    }
    check(model, real);
  }
  toString = () =>
    `navigate(${this.kind}, ${this.source}, ${this.projectId}${this.pinned ? ', pinned' : ''})`;
}

const projectArb = fc.constantFrom(...PROJECTS);
const commandsArb = fc.commands(
  [
    projectArb.map((projectId) => new ToggleCommand(projectId)),
    fc
      .tuple(
        fc.constantFrom('traversal', 'refinement') as fc.Arbitrary<NavigationEvent['kind']>,
        fc.constantFrom('direct', 'history', 'startup', 'view') as fc.Arbitrary<
          NavigationEvent['source']
        >,
        projectArb,
        fc.boolean()
      )
      .map(
        ([kind, source, projectId, pinned]) => new NavigateCommand(kind, source, projectId, pinned)
      ),
  ],
  { maxCommands: 30 }
);

describe('sidebar expansion model', () => {
  it('for every sequence of user toggles and navigations, only user toggles reach the persisted expansion, user-initiated task navigation reveals its project for the session, and startup restore, refinements and pinned tasks reveal nothing', () => {
    fc.assert(
      fc.property(fc.subarray(PROJECTS), commandsArb, (initiallyExpanded, commands) => {
        const handle = mementoHandle({
          ...workbenchSidebarMemento.default,
          expandedProjectIds: [...initiallyExpanded],
        });
        const store = new SidebarStore({ projects: new Map() } as unknown as SidebarProjectManager);
        store.attachMemento(handle);
        const onDidNavigate = createEmitter<NavigationEvent>();
        const controller = new SidebarNavigationController(
          { onDidNavigate },
          store,
          (_projectId, taskId) => taskId === PINNED_TASK
        );
        controller.activate();
        try {
          fc.modelRun(
            () => ({
              model: { persisted: new Set(initiallyExpanded), revealed: new Set<string>() },
              real: { store, handle, navigate: (event) => onDidNavigate.emit(event) },
            }),
            commands
          );
        } finally {
          controller.dispose();
        }
      })
    );
  });
});

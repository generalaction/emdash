import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { taskManagerStoreToken } from '@core/features/tasks/contributions/browser/project-store-tokens';
import type { WorkbenchSidebarState } from '@core/features/workbench/contributions/mementos';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import { SidebarStore, type SidebarRow } from './sidebar-store';

// Law: for any mix of projects, task states, pins, archived and automation-run tasks, saved
// project order, saved manual task orders, expansion and sort mode, the sidebar store agrees
// with a direct model of the rendered tree:
// - projects missing from the saved order come first (newest first), then the saved order;
// - an expanded project lists its visible unpinned tasks: with no manual order, newest first by
//   the sort mode's instant with an id tie-break; with a manual order, tasks it does not know
//   are prepended (sorted) ahead of the manual order;
// - archived and automation-run tasks never appear in rows, in next/previous entries, in the
//   per-project list or in the pinned section; pinned tasks appear only in the pinned section;
// - next/previous task entries are exactly the rendered task rows, in order, across projects.
//
// Guards:
// - 0bdf516d36 (PR#2564): store half only. Next/previous task walked a per-project task list
//   instead of `visibleTaskEntries` (the rendered task rows, across projects). The command side
//   (task-scope) and the Monaco key-clash fixes of the same PR are not exercised here.
// - 8b39d72609 (PR#1962): archived tasks were not filtered out of the navigation list (the
//   archived clause now lives in `isVisibleRegularTask`, shared by rows and entries).
// - 397bd23a38 (PR#1962): `visibleTaskIdsForProject` listed pinned tasks. Narrow: that method
//   has no production caller today (navigation uses `visibleTaskEntries`).
// - 8992deaf6e (PR#1505): manual-order part only: tasks missing from a saved manual order are
//   placed above it, not after it.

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

type SortBy = WorkbenchSidebarState['taskSortBy'];

type TaskSpec = {
  id: string;
  registered: boolean;
  createdAt: string;
  updatedAt: string;
  lastInteractedAt?: string;
  archived: boolean;
  automation: boolean;
  pinned: boolean;
};

type ProjectSpec = { id: string; createdAt: string; expanded: boolean; tasks: TaskSpec[] };

type Scenario = {
  projects: ProjectSpec[];
  projectOrder: string[];
  manualOrders: Record<string, string[]>;
  sortBy: SortBy;
};

// Few distinct instants so ties (and the id tie-break) are common.
const instant = fc
  .integer({ min: 0, max: 2 })
  .map((day) => new Date(Date.UTC(2026, 0, 1 + day)).toISOString());

const rarely = fc.constantFrom(false, false, true);

const taskSpec = (id: string): fc.Arbitrary<TaskSpec> =>
  fc.record(
    {
      id: fc.constant(id),
      registered: fc.boolean(),
      createdAt: instant,
      updatedAt: instant,
      lastInteractedAt: instant,
      archived: rarely,
      automation: rarely,
      pinned: rarely,
    },
    {
      requiredKeys: [
        'id',
        'registered',
        'createdAt',
        'updatedAt',
        'archived',
        'automation',
        'pinned',
      ],
    }
  );

const scenario: fc.Arbitrary<Scenario> = fc
  .array(fc.tuple(instant, fc.boolean(), fc.nat({ max: 4 })), { minLength: 1, maxLength: 4 })
  .chain((projectShapes) =>
    fc
      .tuple(
        ...projectShapes.map(([createdAt, expanded, taskCount], p) =>
          fc
            .tuple(...Array.from({ length: taskCount }, (_, t) => taskSpec(`t${p}${t}`)))
            // Tasks reach the store in arbitrary (not id) order, so the id tie-break is observable.
            .chain((tasks) =>
              fc.shuffledSubarray(tasks, { minLength: tasks.length, maxLength: tasks.length })
            )
            .map((tasks): ProjectSpec => ({
              id: `p${p}`,
              createdAt,
              expanded,
              tasks: tasks as TaskSpec[],
            }))
        )
      )
      .chain((projects) => {
        const projectIds = projects.map((p) => p.id);
        return fc.record({
          projects: fc.constant(projects),
          projectOrder: fc
            .subarray([...projectIds, 'gone-project'])
            .chain((ids) =>
              fc.shuffledSubarray(ids, { minLength: ids.length, maxLength: ids.length })
            ),
          manualOrders: fc.record(
            Object.fromEntries(
              projects.map((p) => [
                p.id,
                fc
                  .subarray([...p.tasks.map((t) => t.id), 'gone-task'])
                  .chain((ids) =>
                    fc.shuffledSubarray(ids, { minLength: ids.length, maxLength: ids.length })
                  ),
              ])
            )
          ),
          sortBy: fc.constantFrom<SortBy>('created-at', 'updated-at'),
        });
      })
  );

function buildStore(s: Scenario): SidebarStore {
  const manager = {
    projects: new Map(
      s.projects.map((p) => {
        const tasks = new Map(
          p.tasks.map((t) => [
            t.id,
            {
              state: t.registered ? 'provisioned' : 'unregistered',
              data: {
                id: t.id,
                type: t.automation ? 'automation-run' : 'coding-agent',
                isPinned: t.pinned,
                createdAt: t.createdAt,
                ...(t.registered
                  ? {
                      updatedAt: t.updatedAt,
                      archivedAt: t.archived ? t.updatedAt : null,
                      ...(t.lastInteractedAt ? { lastInteractedAt: t.lastInteractedAt } : {}),
                    }
                  : { lastInteractedAt: t.lastInteractedAt ?? t.updatedAt }),
              },
            },
          ])
        );
        return [
          p.id,
          {
            id: p.id,
            createdAt: p.createdAt,
            context: {
              kind: 'available',
              context: {
                get: (token: unknown) => (token === taskManagerStoreToken ? { tasks } : undefined),
              },
            },
          },
        ];
      })
    ),
  } as unknown as ConstructorParameters<typeof SidebarStore>[0];
  let value: WorkbenchSidebarState = {
    version: '1',
    expandedProjectIds: s.projects.filter((p) => p.expanded).map((p) => p.id),
    projectOrder: s.projectOrder,
    taskOrderByProject: s.manualOrders,
    taskSortBy: s.sortBy,
  } as WorkbenchSidebarState;
  const handle = {
    get value() {
      return value;
    },
    update: (
      next: WorkbenchSidebarState | ((v: WorkbenchSidebarState) => WorkbenchSidebarState)
    ) => {
      value = typeof next === 'function' ? next(value) : next;
    },
  } as unknown as MementoHandle<WorkbenchSidebarState>;
  const store = new SidebarStore(manager);
  store.attachMemento(handle);
  return store;
}

// ── The model ──────────────────────────────────────────────────────────────────────────────

const isVisible = (t: TaskSpec) => !t.automation && !(t.registered && t.archived);

function sortInstant(t: TaskSpec, sortBy: SortBy): string {
  if (sortBy === 'created-at') return t.createdAt;
  // Registered tasks fall back to updatedAt; unregistered ones are built with that fallback.
  return t.lastInteractedAt ?? t.updatedAt;
}

function newestFirst(tasks: TaskSpec[], sortBy: SortBy): TaskSpec[] {
  return [...tasks].sort((a, b) => {
    const ia = sortInstant(a, sortBy);
    const ib = sortInstant(b, sortBy);
    if (ia !== ib) return ia < ib ? 1 : -1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function modelProjectOrder(s: Scenario): ProjectSpec[] {
  const unsaved = s.projects
    .filter((p) => !s.projectOrder.includes(p.id))
    .sort((a, b) =>
      a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? 1 : -1) : a.id < b.id ? -1 : 1
    );
  const saved = s.projectOrder.flatMap((id) => s.projects.filter((p) => p.id === id));
  return [...unsaved, ...saved];
}

function modelTaskOrder(s: Scenario, p: ProjectSpec): string[] {
  const tasks = p.tasks.filter((t) => isVisible(t) && !t.pinned);
  const manual = s.manualOrders[p.id] ?? [];
  if (manual.length === 0) return newestFirst(tasks, s.sortBy).map((t) => t.id);
  const known = manual.filter((id) => tasks.some((t) => t.id === id));
  const fresh = newestFirst(
    tasks.filter((t) => !manual.includes(t.id)),
    s.sortBy
  ).map((t) => t.id);
  return [...fresh, ...known];
}

describe('SidebarStore order', () => {
  it('matches the rendered tree model for rows, next/previous entries and the pinned section', () => {
    fc.assert(
      fc.property(scenario, (s) => {
        const store = buildStore(s);
        const rows = modelProjectOrder(s).flatMap((p): SidebarRow[] => [
          { kind: 'project', projectId: p.id },
          ...(p.expanded
            ? modelTaskOrder(s, p).map((taskId) => ({
                kind: 'task' as const,
                projectId: p.id,
                taskId,
              }))
            : []),
        ]);
        expect(store.sidebarRows).toEqual(rows);
        expect(store.visibleTaskEntries).toEqual(
          rows.flatMap((r) =>
            r.kind === 'task' ? [{ projectId: r.projectId, taskId: r.taskId }] : []
          )
        );
        for (const p of s.projects) {
          expect(store.visibleTaskIdsForProject(p.id), p.id).toEqual(modelTaskOrder(s, p));
        }
        const pinned = newestFirst(
          s.projects.flatMap((p) => p.tasks.filter((t) => isVisible(t) && t.pinned)),
          s.sortBy
        ).map((t) => t.id);
        expect(store.pinnedSidebarEntries.map((e) => e.taskId)).toEqual(pinned);
      })
    );
  });
});

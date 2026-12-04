// @vitest-environment jsdom

import fc from 'fast-check';
import { act, createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskStore } from '@core/features/tasks/api/browser/stores/task-store';
import { taskManagerStoreToken } from '@core/features/tasks/contributions/browser/project-store-tokens';
import { SidebarStore } from './sidebar-store';
import { TaskSidebarTrailingSlot } from './task-sidebar-agent-status';

// Law: for either sort mode, the time printed on each idle sidebar task row is the instant that
// row is sorted by (created time when sorting by creation; last interaction, else last update,
// when sorting by update), so reading the times down a project's task list never goes forward
// in time.
//
// Guards 499d47b229: rows always showed the created time, so under "sort by last update" the
// displayed times contradicted the order of the list.

const store = vi.hoisted(() => ({ current: null as unknown }));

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
vi.mock('@core/features/workbench/contributions/browser/app-stores', () => ({
  getSidebarStore: () => store.current,
}));
vi.mock('@core/features/conversations/api/browser/conversation-selectors', () => ({
  taskAgentStatus: () => null,
}));
vi.mock('@core/primitives/react-hooks/browser/use-delay-boolean', () => ({
  useDelayedBoolean: () => false,
}));
vi.mock('@emdash/ui/react/components', () => ({
  AgentStatus: () => null,
  BrailleSpinner: () => null,
}));
vi.mock('@emdash/ui/react/primitives', async () => {
  const { createElement: h } = await import('react');
  return {
    RelativeTime: ({ value }: { value: string }) => h('time', { 'data-value': value }),
    Tooltip: { Root: () => null, Trigger: () => null, Content: () => null },
  };
});

// A handful of instants so ties and every ordering between created/updated/interacted show up.
const instant = fc
  .integer({ min: 0, max: 6 })
  .map((day) => new Date(Date.UTC(2026, 0, 1 + day)).toISOString());

type TaskSpec =
  | { registered: true; createdAt: string; updatedAt: string; lastInteractedAt?: string }
  | { registered: false; createdAt: string; lastInteractedAt: string };

const taskSpec: fc.Arbitrary<TaskSpec> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record(
      {
        registered: fc.constant(true as const),
        createdAt: instant,
        updatedAt: instant,
        lastInteractedAt: instant,
      },
      { requiredKeys: ['registered', 'createdAt', 'updatedAt'] }
    ),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      registered: fc.constant(false as const),
      createdAt: instant,
      lastInteractedAt: instant,
    }),
  }
);

function makeTask(id: string, spec: TaskSpec) {
  const data = { id, type: 'coding-agent', isPinned: false, archivedAt: null, ...spec };
  return { state: spec.registered ? 'provisioned' : 'unregistered', data, isBootstrapping: false };
}

function expectedInstant(spec: TaskSpec, sortBy: 'created-at' | 'updated-at'): string {
  if (sortBy === 'created-at') return spec.createdAt;
  return spec.registered ? (spec.lastInteractedAt ?? spec.updatedAt) : spec.lastInteractedAt;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

// Each run mounts a React root; at high run counts this exceeds Vitest's default timeout.
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe('TaskSidebarTrailingSlot', () => {
  it(
    'shows each row the instant it is sorted by, so times never increase down the list',
    () => {
      fc.assert(
        fc.property(
          fc.array(taskSpec, { minLength: 1, maxLength: 6 }),
          fc.constantFrom('created-at' as const, 'updated-at' as const),
          (specs, sortBy) => {
            const tasks = new Map(
              specs.map((spec, i) => [`task-${i}`, makeTask(`task-${i}`, spec)])
            );
            const manager = {
              projects: new Map([
                [
                  'project-1',
                  {
                    id: 'project-1',
                    createdAt: '2026-01-01T00:00:00.000Z',
                    context: {
                      kind: 'available',
                      context: {
                        get: (token: unknown) =>
                          token === taskManagerStoreToken ? { tasks } : undefined,
                      },
                    },
                  },
                ],
              ]),
            } as unknown as ConstructorParameters<typeof SidebarStore>[0];
            const sidebar = new SidebarStore(manager);
            sidebar.applySort(sortBy);
            store.current = sidebar;

            const orderedIds = sidebar.visibleTaskIdsForProject('project-1');
            const container = document.createElement('div');
            const root = createRoot(container);
            act(() =>
              root.render(
                createElement(
                  Fragment,
                  null,
                  orderedIds.map((id) =>
                    createElement(
                      'div',
                      { key: id, 'data-task': id },
                      createElement(TaskSidebarTrailingSlot, {
                        task: tasks.get(id) as unknown as TaskStore,
                        showTimestamp: true,
                      })
                    )
                  )
                )
              )
            );
            const shown = orderedIds.map(
              (id) =>
                container.querySelector(`[data-task="${id}"] time`)?.getAttribute('data-value') ??
                null
            );
            act(() => root.unmount());

            const expected = orderedIds.map((id) =>
              expectedInstant(specs[Number(id.slice('task-'.length))], sortBy)
            );
            expect(shown).toEqual(expected);
            for (let i = 1; i < shown.length; i++) {
              expect(String(shown[i]) <= String(shown[i - 1]), `row ${i} shows a later time`).toBe(
                true
              );
            }
          }
        ),
        { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
      );
    },
    timeout
  );
});

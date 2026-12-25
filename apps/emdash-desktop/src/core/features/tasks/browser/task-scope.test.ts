import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandAvailability } from '@core/primitives/view-scopes/api';
import { TaskScope } from './task-scope';

type Binding = { availability(): CommandAvailability; execute(): void };
type Params = { projectId: string; taskId: string };

const mocks = vi.hoisted(() => ({
  implementation: undefined as unknown,
  navigate: vi.fn(),
  visibleTaskEntries: [] as Params[],
}));

vi.mock('@emdash/ui/react/primitives', () => ({ toast: vi.fn() }));
vi.mock('@core/features/browser/api/browser/browser-controls-registry', () => ({
  browserControlsRegistry: {},
}));
vi.mock('@core/features/source-control/api/browser/git-action-handlers', () => ({}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({}));
vi.mock(
  '@core/features/source-control/api/browser/stores/task-source-control-selectors',
  () => ({})
);
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskStore: () => ({ state: 'provisioned' }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({}));
vi.mock('@core/features/workbench/contributions/browser/app-stores', () => ({
  getSidebarStore: () => ({ visibleTaskEntries: mocks.visibleTaskEntries }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({}));
vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({}));
vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock('@core/primitives/view-scopes/browser', () => ({ scopes: {} }));
vi.mock('@core/primitives/view-scopes/react', () => ({
  useViewScope: (_ref: unknown, implementation: unknown) => {
    mocks.implementation = implementation;
    return { instance: undefined };
  },
  ViewScopeInstanceProvider: () => null,
}));

const FIRST = { projectId: 'project-1', taskId: 'task-1' };
const MIDDLE = { projectId: 'project-1', taskId: 'task-2' };
const LAST = { projectId: 'project-2', taskId: 'task-3' };
const UNLISTED = { projectId: 'project-2', taskId: 'task-4' };

function binding(commandId: 'task.nextTask' | 'task.prevTask', params: Params): Binding {
  renderToStaticMarkup(createElement(() => TaskScope({ ...params, children: null })));
  return (mocks.implementation as Record<string, (params: Params) => Binding>)[commandId](params);
}

describe('next and previous task commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.visibleTaskEntries = [FIRST, MIDDLE, LAST];
  });

  it.each([
    ['task.nextTask', FIRST, MIDDLE],
    ['task.nextTask', MIDDLE, LAST],
    ['task.prevTask', MIDDLE, FIRST],
    ['task.prevTask', LAST, MIDDLE],
  ] as const)('%s from $taskId opens the adjacent sidebar task', (commandId, current, target) => {
    const command = binding(commandId, current);

    expect(command.availability()).toMatchObject({ kind: 'enabled' });
    command.execute();
    expect(mocks.navigate).toHaveBeenCalledOnce();
    expect(mocks.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ viewId: 'task', params: target })
    );
  });

  it.each([
    ['task.nextTask', 'the last task', LAST, 'No next task'],
    ['task.nextTask', 'a task that is not listed', UNLISTED, 'No next task'],
    ['task.prevTask', 'the first task', FIRST, 'No previous task'],
    ['task.prevTask', 'a task that is not listed', UNLISTED, 'No previous task'],
  ] as const)('%s is unavailable from %s', (commandId, _name, current, reason) => {
    const command = binding(commandId, current);

    expect(command.availability()).toMatchObject({ kind: 'disabled', reason });
    command.execute();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
});

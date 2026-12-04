/**
 * Property test: each task has its own pull request association.
 *
 * Law: for every set of tasks and every sequence of association updates to any of them, each
 * task's association store shows exactly the last update made to that task (or nothing), and
 * an update to one task never changes another task's pull requests.
 *
 * Guards:
 * - 4de604abf7 fix: clear stale PR data when switching tasks (#498): PR state leaked across tasks.
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { getTaskPrAssociationStore } from '@core/features/source-control/api/browser/stores/task-source-control-selectors';
import { createUnprovisionedTask } from '@core/features/tasks/api/browser/stores/task-store';
import type { Task } from '@core/primitives/tasks/api';

vi.mock('@core/manifests/browser/task-persistent-stores', async () => {
  const { sourceControlPersistentTaskStoreContributions } = await import('./task-stores');
  return {
    taskPersistentStoreContributions: sourceControlPersistentTaskStoreContributions.filter(
      (contribution) => contribution.token.id === 'source-control.task-pr-association'
    ),
  };
});
vi.mock('@core/manifests/browser/task-scoped-stores', () => ({ taskStoreContributions: [] }));

function task(id: string): Task {
  return {
    id,
    projectId: 'project-1',
    name: id,
    status: 'todo',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    statusChangedAt: '2026-01-01T00:00:00.000Z',
    isPinned: false,
    prs: [],
    conversations: {},
    workspaceId: `ws-${id}`,
    type: 'task',
  } as Task;
}

function prRef(n: number): Task['prs'][number] {
  return {
    url: `https://github.com/o/r/pull/${n}`,
    repositoryUrl: 'https://github.com/o/r',
  } as Task['prs'][number];
}

type Model = { pullRequests: Map<number, string[]> };
type Real = { stores: ReturnType<typeof createUnprovisionedTask>[] };

/** Each task shows exactly the pull requests last associated with it, or none. */
function check(model: Model, real: Real): void {
  real.stores.forEach((store, i) => {
    const urls = getTaskPrAssociationStore(store).pullRequests.map((p) => p.url);
    expect(urls).toEqual(model.pullRequests.get(i) ?? []);
  });
}

class Associate implements fc.Command<Model, Real> {
  constructor(
    readonly task: number,
    readonly numbers: number[]
  ) {}
  check = () => true;
  run(model: Model, real: Real): void {
    const i = this.task % real.stores.length;
    getTaskPrAssociationStore(real.stores[i]!).setAssociation(this.numbers.map(prRef), {
      kind: 'unknown',
    });
    model.pullRequests.set(
      i,
      this.numbers.map((n) => prRef(n).url)
    );
    check(model, real);
  }
  toString = () => `associate(task ${this.task}, ${JSON.stringify(this.numbers)})`;
}

const commands = [
  fc
    .tuple(fc.nat(3), fc.array(fc.integer({ min: 1, max: 9 }), { maxLength: 2 }))
    .map(([task, numbers]) => new Associate(task, numbers)),
];

describe('task PR association stores', () => {
  it('keep each task’s pull requests separate', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 4 }),
        fc.commands(commands, { maxCommands: 8 }),
        (count, cmds) => {
          const real: Real = {
            stores: Array.from({ length: count }, (_, i) => createUnprovisionedTask(task(`t${i}`))),
          };
          const model: Model = { pullRequests: new Map() };
          // Fresh stores start empty.
          check(model, real);
          fc.modelRun(() => ({ model, real }), cmds);
        }
      )
    );
  });
});

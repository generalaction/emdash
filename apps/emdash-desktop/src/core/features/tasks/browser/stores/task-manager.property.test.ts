/**
 * Property: the renderer task list owns its TaskStores — every store that leaves the map is
 * disposed exactly once, a store in the map is never disposed, and failed creations stay
 * recoverable with their original inputs.
 *
 * Model-based (`fc.commands`) over the real `TaskManagerStore`. The server is a set of
 * task ids; commands create (server answers ok / error result / throws), retry and dismiss
 * failed creations, delete (server ok / fails), remove a task on the server only (deleted
 * elsewhere, followed by the snapshot that no longer lists it), and deliver task-list
 * snapshots of the server. Each delete is answered before the next command.
 *
 * Laws, after every command:
 *  - ownership: every TaskStore instance ever put in `tasks` is either in `tasks` and not
 *    disposed, or not in `tasks` and disposed exactly once;
 *  - the map holds exactly the server's tasks plus local failed/pending creations;
 *  - a failed creation shows `create-error`, can be retried, and a retry sends the same
 *    parameters as the first attempt; a dismissed one is gone without a server call;
 *  - a failed delete puts the same store back (same instance, not disposed);
 *  - a task that leaves the server's snapshot has its store disposed exactly once.
 *
 * Guards:
 *  - 1669115897 (#3548) a failed task creation left a dead row with no way to retry or
 *    dismiss it; a retry must reuse the original inputs, send once per click burst, and a
 *    dismissed row must be released. Its renderer half, in `task-manager.ts`.
 */
import { err, ok } from '@emdash/shared';
import fc from 'fast-check';
import { runInAction } from 'mobx';
import { describe, it, vi } from 'vitest';
import type { ProjectHostAccess } from '@core/features/projects/api/browser/stores/project-context';
import { TaskManagerStore } from '@core/features/tasks/api/browser/stores/task-manager';
import { TaskStore } from '@core/features/tasks/api/browser/stores/task-store';
import type { CreateTaskParams, Task } from '@core/primitives/tasks/api';

const wire = vi.hoisted(() => ({
  createTask: vi.fn(),
  deleteTasks: vi.fn(),
}));

vi.mock('@core/manifests/browser/task-persistent-stores', () => ({
  taskPersistentStoreContributions: [],
}));
vi.mock('@core/manifests/browser/task-scoped-stores', () => ({ taskStoreContributions: [] }));
vi.mock('@core/features/tasks/api/browser/client', () => ({
  getTasksWireClient: async () => wire,
}));
vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({
    currentRef: { viewId: 'project', params: { projectId: 'project-1' } },
    invalidateSubject: vi.fn(),
    navigate: vi.fn(),
  }),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectManagerStore: () => ({ projects: new Map() }),
  getProjectStore: vi.fn(),
  getProjectSshConnectionId: vi.fn(),
  projectData: () => null,
}));
vi.mock('@emdash/ui/react/primitives', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

const IDS = ['t1', 't2', 't3'] as const;

function makeTask(id: string): Task {
  return {
    id,
    projectId: 'project-1',
    name: `Task ${id}`,
    status: 'todo',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    statusChangedAt: '2026-01-01T00:00:00.000Z',
    isPinned: false,
    prs: [],
    conversations: {},
    workspaceId: undefined,
    type: 'task',
  } as unknown as Task;
}

function params(id: string, name: string): CreateTaskParams {
  return {
    id,
    projectId: 'project-1',
    taskConfig: { version: '1', name },
    workspaceConfig: {
      version: '2',
      git: { kind: 'none' },
      workspace: { kind: 'repository-instance', workspaceId: 'workspace-1' },
    },
  } as CreateTaskParams;
}

type Model = {
  server: Set<string>;
  /** id → params of the first attempt, for local creations not (yet) on the server */
  failed: Map<string, CreateTaskParams>;
  createCalls: number;
};
type Real = {
  manager: TaskManagerStore;
  seen: Set<TaskStore>;
  disposals: Map<TaskStore, number>;
};

function fail(message: string): never {
  throw new Error(message);
}

function observe(r: Real): void {
  for (const store of r.manager.tasks.values()) r.seen.add(store);
}

function checkLaws(m: Model, r: Real): void {
  observe(r);
  for (const store of r.seen) {
    const disposed = r.disposals.get(store) ?? 0;
    const inMap = r.manager.tasks.get(store.data.id) === store;
    if (inMap && disposed !== 0) fail(`${store.data.id}: store in the list was disposed`);
    if (!inMap && disposed !== 1) fail(`${store.data.id}: dropped store disposed ${disposed}×`);
  }
  const expected = new Set([...m.server, ...m.failed.keys()]);
  const actual = new Set(r.manager.tasks.keys());
  if ([...expected].sort().join() !== [...actual].sort().join()) {
    fail(`list [${[...actual].sort()}] ≠ model [${[...expected].sort()}]`);
  }
  for (const id of m.failed.keys()) {
    const store = r.manager.tasks.get(id);
    if (store?.phase !== 'create-error' || !r.manager.canRetryFailedCreate(id)) {
      fail(`${id}: failed creation is not retryable (phase ${store?.phase})`);
    }
  }
}

class Create implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly id: string,
    readonly answer: 'ok' | 'error' | 'throws'
  ) {}
  check = (m: Readonly<Model>) => !m.server.has(this.id) && !m.failed.has(this.id);
  async run(m: Model, r: Real) {
    const sent = params(this.id, `Task ${this.id}`);
    await this.send(m, r, () => r.manager.createTask(sent), sent);
  }
  async send(m: Model, r: Real, call: () => Promise<void>, original: CreateTaskParams) {
    const before = wire.createTask.mock.calls.length;
    wire.createTask.mockImplementationOnce(async () => {
      if (this.answer === 'throws') throw new Error('Request failed');
      if (this.answer === 'error') return err({ type: 'provision-failed', message: 'Host busy' });
      return ok({ task: makeTask(this.id) });
    });
    await call().catch(() => undefined);
    observe(r);
    const calls = wire.createTask.mock.calls.slice(before);
    if (calls.length !== 1) fail(`${this.id}: ${calls.length} create requests for one action`);
    if (JSON.stringify(calls[0]![0]) !== JSON.stringify(original)) {
      fail(`${this.id}: sent ${JSON.stringify(calls[0]![0])}, first attempt was different`);
    }
    m.createCalls += 1;
    if (this.answer === 'ok') {
      m.failed.delete(this.id);
      m.server.add(this.id);
    } else {
      m.failed.set(this.id, original);
    }
    checkLaws(m, r);
  }
  toString = () => `create(${this.id}, ${this.answer})`;
}

class Retry extends Create {
  constructor(
    id: string,
    answer: 'ok' | 'error' | 'throws',
    readonly clicks: 1 | 2
  ) {
    super(id, answer);
  }
  check = (m: Readonly<Model>) => m.failed.has(this.id);
  async run(m: Model, r: Real) {
    await this.send(
      m,
      r,
      // A second click while the first retry is pending must not send again.
      () =>
        Promise.all(
          Array.from({ length: this.clicks }, () => r.manager.retryFailedCreate(this.id))
        ).then(() => undefined),
      m.failed.get(this.id)!
    );
  }
  toString = () => `retry(${this.id}, ${this.answer}, clicks=${this.clicks})`;
}

class Dismiss implements fc.AsyncCommand<Model, Real> {
  constructor(readonly id: string) {}
  check = (m: Readonly<Model>) => m.failed.has(this.id);
  async run(m: Model, r: Real) {
    const before = wire.createTask.mock.calls.length + wire.deleteTasks.mock.calls.length;
    r.manager.dismissFailedCreate(this.id);
    if (wire.createTask.mock.calls.length + wire.deleteTasks.mock.calls.length !== before) {
      fail('dismiss called the server');
    }
    m.failed.delete(this.id);
    checkLaws(m, r);
  }
  toString = () => `dismiss(${this.id})`;
}

class Delete implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly id: string,
    readonly succeeds: boolean
  ) {}
  check = (m: Readonly<Model>) => m.server.has(this.id);
  async run(m: Model, r: Real) {
    const store = r.manager.tasks.get(this.id);
    wire.deleteTasks.mockImplementationOnce(async () => {
      if (!this.succeeds) throw new Error('delete failed');
      return { worktreeErrors: [], removedWorktreeTaskIds: [], failures: [] };
    });
    await r.manager.deleteTasks([this.id]).catch(() => undefined);
    if (this.succeeds) m.server.delete(this.id);
    else if (r.manager.tasks.get(this.id) !== store)
      fail('failed delete did not restore the store');
    checkLaws(m, r);
  }
  toString = () => `delete(${this.id}, ${this.succeeds ? 'ok' : 'fails'})`;
}

class Snapshot implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(m: Model, r: Real) {
    await (
      r.manager as unknown as { _reconcileTaskRows(rows: unknown[]): Promise<void> }
    )._reconcileTaskRows([...m.server].map((id) => ({ ...makeTask(id), activeWorkspace: null })));
    checkLaws(m, r);
  }
  toString = () => 'taskListSnapshot';
}

class RemovedElsewhere implements fc.AsyncCommand<Model, Real> {
  constructor(readonly id: string) {}
  check = (m: Readonly<Model>) => m.server.has(this.id);
  async run(m: Model, r: Real) {
    const store = r.manager.tasks.get(this.id);
    if (!store) fail(`${this.id}: server task has no store`);
    m.server.delete(this.id);
    await new Snapshot().run(m, r);
    if (r.manager.tasks.has(this.id)) fail(`${this.id}: removed on the server but still listed`);
    const disposed = r.disposals.get(store) ?? 0;
    if (disposed !== 1) fail(`${this.id}: removed on the server, store disposed ${disposed}×`);
  }
  toString = () => `removedElsewhere(${this.id})`;
}

const id = fc.constantFrom(...IDS);
const answer = fc.constantFrom<'ok' | 'error' | 'throws'>('ok', 'error', 'throws');
const commands = [
  fc.tuple(id, answer).map(([i, a]) => new Create(i, a)),
  fc.tuple(id, answer).map(([i, a]) => new Create(i, a)),
  fc.tuple(id, answer, fc.constantFrom<1 | 2>(1, 2)).map(([i, a, c]) => new Retry(i, a, c)),
  id.map((i) => new Dismiss(i)),
  fc.tuple(id, fc.boolean()).map(([i, s]) => new Delete(i, s)),
  id.map((i) => new RemovedElsewhere(i)),
  fc.constant(new Snapshot()),
];

describe('TaskManagerStore (property)', () => {
  it('disposes exactly the stores it drops and keeps failed creations retryable', async () => {
    const dispose = TaskStore.prototype.dispose;
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 15 }), async (cmds) => {
        wire.createTask.mockReset();
        wire.deleteTasks.mockReset();
        const disposals = new Map<TaskStore, number>();
        const spy = vi.spyOn(TaskStore.prototype, 'dispose').mockImplementation(function (
          this: TaskStore
        ) {
          disposals.set(this, (disposals.get(this) ?? 0) + 1);
          return dispose.call(this);
        });
        const manager = new TaskManagerStore(
          'project-1',
          { pageData: { invalidate: vi.fn() } } as never,
          {
            requireLive: () => ({ success: true }),
            liveAction: { kind: 'enabled' },
          } as unknown as ProjectHostAccess
        );
        // Provisioning after a successful create is another feature's concern.
        vi.spyOn(manager, 'provisionTask').mockResolvedValue({
          kind: 'active',
          disposition: 'activated',
        });
        const real: Real = { manager, seen: new Set(), disposals };
        const model: Model = { server: new Set(), failed: new Map(), createCalls: 0 };
        try {
          await fc.asyncModelRun(() => ({ model, real }), cmds);
        } finally {
          runInAction(() => manager.dispose());
          spy.mockRestore();
        }
      })
    );
  });
});

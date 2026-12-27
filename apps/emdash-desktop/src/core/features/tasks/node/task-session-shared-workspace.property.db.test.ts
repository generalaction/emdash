/**
 * Law: for every sequence of task creations, opens, archives, restores, terminates, detaches,
 * deletions, project closes (with tmux on or off) and app restarts over tasks that share
 * workspaces, on a host that keeps every session running across restarts and ends all sessions
 * of a workspace when it is asked to deactivate it,
 *  - archive and terminate end the sessions of their task, the ACP one too, which is not a tmux
 *    session and which only the host or a call naming its conversation ends;
 *  - no command ends a session of another task;
 *  - detach, and a project close with tmux enabled, end no session and deactivate nothing;
 *  - a workspace is deactivated on the host exactly when a task on it is archived or terminated
 *    and no other task can still have sessions there: a task that is neither archived nor
 *    deleted can, opened in this run or not, unless this run has ended its sessions and has not
 *    opened it again. So archiving the last task of a workspace always deactivates it.
 *
 * Not covered: deleting a task that is open (deletion does not go through the session manager,
 * which keeps the task mounted), and a host that cannot be reached.
 *
 * Guards: archiving or terminating one task after a restart deactivated the workspace it
 * shared, which ended the sessions of every task on it that had not been opened yet.
 */
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { openFixture } from '@tooling/utils/db';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaskProvider } from '@core/features/projects/api/node/project-provider';
import {
  TaskSessionManager,
  type TaskSessionManagerDependencies,
} from '@core/features/tasks/api/node/task-session-manager';
import { archiveTask } from '@core/features/tasks/node/operations/archiveTask';
import { restoreTask } from '@core/features/tasks/node/operations/restoreTask';
import { makePtySessionId } from '@core/primitives/pty/api';

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const TIMEOUT_MS = Math.max(30_000, 60 * (fc.readConfigureGlobal().numRuns ?? 100));
const PROJECT = 'p';
const TASKS = ['t0', 't1', 't2', 't3'] as const;
const WORKSPACES = ['w0', 'w1'] as const;
type TaskId = (typeof TASKS)[number];
type WorkspaceId = (typeof WORKSPACES)[number];

const conversationOf = (taskId: TaskId) => `c-${taskId}`;
const acpConversationOf = (taskId: TaskId) => `a-${taskId}`;
const sessionOf = (taskId: TaskId) => makePtySessionId(PROJECT, taskId, conversationOf(taskId));

/** A host whose sessions outlive the app, as tmux sessions and a workspace server do. */
class Host {
  /** The tasks with a running TUI agent in a tmux session, and the workspace it runs in. */
  readonly live = new Map<TaskId, WorkspaceId>();
  /** The tasks with a running ACP session, and the workspace it runs in. */
  readonly liveAcp = new Map<TaskId, WorkspaceId>();
  readonly deactivated: string[] = [];

  private readonly done = { success: true as const, data: undefined };

  readonly client = {
    acp: {
      terminate: async ({ conversationId }: { conversationId: string }) => {
        for (const taskId of TASKS) {
          if (acpConversationOf(taskId) === conversationId) this.liveAcp.delete(taskId);
        }
        return this.done;
      },
    },
    terminals: {
      kill: async () => this.done,
      killTmuxSessions: async ({ sessionIdentities }: { sessionIdentities: string[] }) => {
        for (const taskId of TASKS) {
          if (sessionIdentities.includes(sessionOf(taskId))) this.live.delete(taskId);
        }
        return this.done;
      },
    },
    tuiAgents: {
      stop: async ({ conversationId }: { conversationId: string }) => {
        for (const taskId of TASKS) {
          if (conversationOf(taskId) === conversationId) this.live.delete(taskId);
        }
        return this.done;
      },
    },
    workspaceRegistry: {
      // The registry ends every session under the workspace path, whichever task started it.
      deactivateWorkspace: async ({ workspaceId }: { workspaceId: string }) => {
        this.deactivated.push(workspaceId);
        for (const sessions of [this.live, this.liveAcp]) {
          for (const [taskId, workspace] of sessions) {
            if (workspace === workspaceId) sessions.delete(taskId);
          }
        }
        return this.done;
      },
    },
  };
}

type Model = {
  /** Every task there has been: a task id is never used for a second task. */
  created: Set<TaskId>;
  /** The task rows in the database. */
  rows: Map<TaskId, { workspace: WorkspaceId; archived: boolean }>;
  /** Opened in this run of the app and not stopped since. */
  mounted: Set<TaskId>;
  /** Archived or terminated in this run of the app and not opened since. */
  ended: Set<TaskId>;
  /** The tasks whose sessions, a TUI agent and an ACP one, are running on the host. */
  live: Set<TaskId>;
};

function emptyModel(): Model {
  return {
    created: new Set(),
    rows: new Map(),
    mounted: new Set(),
    ended: new Set(),
    live: new Set(),
  };
}

class Real {
  readonly host = new Host();
  manager: TaskSessionManager;

  constructor(readonly fixture: Fixture) {
    fixture.sqlite.exec('DELETE FROM conversations; DELETE FROM tasks;');
    this.manager = this.start();
  }

  /** The app starts: nothing is mounted, the database and the host are what they were. */
  start(): TaskSessionManager {
    return new TaskSessionManager({
      db: this.fixture.db,
      deactivateWorkspaceParticipants: async () => undefined,
      runtimes: { client: async () => ({ success: true as const, data: this.host.client }) },
      workspaceIdentity: {
        resolve: async (workspaceId: string) => ({
          workspaceId,
          projectId: PROJECT,
          host: LOCAL_HOST_REF,
          path: `/wt/${workspaceId}`,
        }),
      },
    } as unknown as TaskSessionManagerDependencies);
  }

  /** As the task's provider does, it stops the TUI agents only. */
  provider(taskId: TaskId): TaskProvider {
    return {
      taskId,
      conversations: {
        detachAll: async () => undefined,
        destroyAll: async () => void this.host.live.delete(taskId),
      },
    } as unknown as TaskProvider;
  }
}

/**
 * Checks the effects of stopping `stopped` with one mode against the model, then applies them
 * to it.
 */
function expectStopped(
  model: Model,
  real: Real,
  deactivatedBefore: number,
  stopped: TaskId[],
  mode: 'detach' | 'terminate' | 'archive'
): void {
  const stoppedSet = new Set(stopped);
  const expected: string[] = [];
  if (mode !== 'detach') {
    const workspaces = new Set(stopped.map((taskId) => model.rows.get(taskId)!.workspace));
    for (const workspace of workspaces) {
      const kept = [...model.rows].some(
        ([taskId, row]) =>
          !stoppedSet.has(taskId) &&
          row.workspace === workspace &&
          !row.archived &&
          (model.mounted.has(taskId) || !model.ended.has(taskId))
      );
      if (!kept) expected.push(workspace);
    }
  }
  expect(real.host.deactivated.slice(deactivatedBefore).sort()).toEqual(expected.sort());

  for (const taskId of stopped) {
    model.mounted.delete(taskId);
    if (mode === 'detach') continue;
    model.ended.add(taskId);
    model.live.delete(taskId);
    if (mode === 'archive') model.rows.get(taskId)!.archived = true;
  }
  expectSessions(model, real);
}

/** Every session the model expects is running, and no other: none was ended by another task. */
function expectSessions(model: Model, real: Real): void {
  expect([...real.host.live.keys()].sort()).toEqual([...model.live].sort());
  expect([...real.host.liveAcp.keys()].sort()).toEqual([...model.live].sort());
  for (const taskId of TASKS) {
    expect(real.manager.getWorkspaceId(taskId)).toBe(
      model.mounted.has(taskId) ? model.rows.get(taskId)?.workspace : undefined
    );
  }
}

class Create implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly taskId: TaskId,
    readonly workspace: WorkspaceId
  ) {}
  check(model: Readonly<Model>): boolean {
    return !model.created.has(this.taskId);
  }
  async run(model: Model, real: Real): Promise<void> {
    real.fixture.sqlite
      .prepare(
        `INSERT INTO tasks (id, project_id, name, status, workspace_id)
           VALUES (?, '${PROJECT}', 'task', 'in_progress', ?)`
      )
      .run(this.taskId, this.workspace);
    real.fixture.sqlite
      .prepare(
        `INSERT INTO conversations (id, title, project_id, task_id, type)
           VALUES (?, 'c', '${PROJECT}', ?, 'pty')`
      )
      .run(conversationOf(this.taskId), this.taskId);
    real.fixture.sqlite
      .prepare(
        `INSERT INTO conversations (id, title, project_id, task_id, type)
           VALUES (?, 'c', '${PROJECT}', ?, 'acp')`
      )
      .run(acpConversationOf(this.taskId), this.taskId);
    model.created.add(this.taskId);
    model.rows.set(this.taskId, { workspace: this.workspace, archived: false });
    expectSessions(model, real);
  }
  toString(): string {
    return `create(${this.taskId}, ${this.workspace})`;
  }
}

/** The task is opened: it is mounted, and its agents run in sessions on the host. */
class Open implements fc.AsyncCommand<Model, Real> {
  constructor(readonly taskId: TaskId) {}
  check(model: Readonly<Model>): boolean {
    const row = model.rows.get(this.taskId);
    return row !== undefined && !row.archived && !model.mounted.has(this.taskId);
  }
  async run(model: Model, real: Real): Promise<void> {
    const { workspace } = model.rows.get(this.taskId)!;
    real.host.live.set(this.taskId, workspace);
    real.host.liveAcp.set(this.taskId, workspace);
    await real.manager.registerTask(
      this.taskId,
      { taskProvider: real.provider(this.taskId), persistData: { workspaceId: workspace } },
      PROJECT
    );
    model.mounted.add(this.taskId);
    model.ended.delete(this.taskId);
    model.live.add(this.taskId);
    expectSessions(model, real);
  }
  toString(): string {
    return `open(${this.taskId})`;
  }
}

class Archive implements fc.AsyncCommand<Model, Real> {
  constructor(readonly taskId: TaskId) {}
  check(model: Readonly<Model>): boolean {
    return model.rows.get(this.taskId)?.archived === false;
  }
  async run(model: Model, real: Real): Promise<void> {
    const before = real.host.deactivated.length;
    await archiveTask(real.fixture.db, real.manager, PROJECT, this.taskId, {
      capture: () => undefined,
    });
    expectStopped(model, real, before, [this.taskId], 'archive');
  }
  toString(): string {
    return `archive(${this.taskId})`;
  }
}

class Restore implements fc.AsyncCommand<Model, Real> {
  constructor(readonly taskId: TaskId) {}
  check(model: Readonly<Model>): boolean {
    return model.rows.get(this.taskId)?.archived === true;
  }
  async run(model: Model, real: Real): Promise<void> {
    await restoreTask(real.fixture.db, this.taskId);
    model.rows.get(this.taskId)!.archived = false;
    expectSessions(model, real);
  }
  toString(): string {
    return `restore(${this.taskId})`;
  }
}

/** Terminate or detach of one task, opened in this run or not. */
class Teardown implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly taskId: TaskId,
    readonly mode: 'detach' | 'terminate'
  ) {}
  check(model: Readonly<Model>): boolean {
    return model.rows.get(this.taskId)?.archived === false;
  }
  async run(model: Model, real: Real): Promise<void> {
    const before = real.host.deactivated.length;
    const { workspace } = model.rows.get(this.taskId)!;
    const result = await real.manager.teardownTask(this.taskId, this.mode, workspace);
    expect(result.success).toBe(true);
    expectStopped(model, real, before, [this.taskId], this.mode);
  }
  toString(): string {
    return `teardown(${this.taskId}, ${this.mode})`;
  }
}

class CloseProject implements fc.AsyncCommand<Model, Real> {
  constructor(readonly tmux: boolean) {}
  check(): boolean {
    return true;
  }
  async run(model: Model, real: Real): Promise<void> {
    const before = real.host.deactivated.length;
    const mode = this.tmux ? 'detach' : 'terminate';
    const stopped = [...model.mounted];
    await real.manager.teardownAllForProject(PROJECT, mode);
    expectStopped(model, real, before, stopped, mode);
  }
  toString(): string {
    return `closeProject(tmux=${this.tmux})`;
  }
}

/** The app is closed without stopping anything and started again. */
class Restart implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true;
  }
  async run(model: Model, real: Real): Promise<void> {
    real.manager = real.start();
    model.mounted.clear();
    model.ended.clear();
    expectSessions(model, real);
  }
  toString(): string {
    return 'restart()';
  }
}

/** Deletion ends the sessions of the task through its own cleanup, and removes the row. */
class Delete implements fc.AsyncCommand<Model, Real> {
  constructor(readonly taskId: TaskId) {}
  check(model: Readonly<Model>): boolean {
    return model.rows.has(this.taskId) && !model.mounted.has(this.taskId);
  }
  async run(model: Model, real: Real): Promise<void> {
    real.host.live.delete(this.taskId);
    real.host.liveAcp.delete(this.taskId);
    real.fixture.sqlite.prepare('DELETE FROM conversations WHERE task_id = ?').run(this.taskId);
    real.fixture.sqlite.prepare('DELETE FROM tasks WHERE id = ?').run(this.taskId);
    model.rows.delete(this.taskId);
    model.live.delete(this.taskId);
    expectSessions(model, real);
  }
  toString(): string {
    return `delete(${this.taskId})`;
  }
}

const taskArb = fc.constantFrom(...TASKS);
const commandsArb = fc.commands(
  [
    fc
      .tuple(taskArb, fc.constantFrom(...WORKSPACES))
      .map(([taskId, workspace]) => new Create(taskId, workspace)),
    taskArb.map((taskId) => new Open(taskId)),
    taskArb.map((taskId) => new Archive(taskId)),
    taskArb.map((taskId) => new Restore(taskId)),
    fc
      .tuple(taskArb, fc.constantFrom('detach' as const, 'terminate' as const))
      .map(([taskId, mode]) => new Teardown(taskId, mode)),
    fc.boolean().map((tmux) => new CloseProject(tmux)),
    fc.constant(new Restart()),
    taskArb.map((taskId) => new Delete(taskId)),
  ],
  { size: '+1' }
);

describe('task sessions on a shared workspace (property)', () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await openFixture('empty');
    fixture.sqlite.exec(`
      INSERT INTO workspaces (id, type, kind, location, path) VALUES
        ('root', 'local', 'repository', 'local', '/repo'),
        ('w0', 'local', 'worktree', 'local', '/wt/w0'),
        ('w1', 'local', 'worktree', 'local', '/wt/w1');
      INSERT INTO projects (id, name, repository_workspace_id) VALUES ('${PROJECT}', 'P', 'root');
    `);
  });

  afterAll(() => {
    fixture.close();
  });

  it(
    'ends the sessions of the stopped task only, and deactivates a workspace no task still uses',
    async () => {
      await fc.assert(
        fc.asyncProperty(commandsArb, async (commands) => {
          await fc.asyncModelRun(
            () => ({
              model: emptyModel(),
              real: new Real(fixture),
            }),
            commands
          );
        }),
        { interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8), markInterruptAsFailure: true }
      );
    },
    TIMEOUT_MS
  );
});

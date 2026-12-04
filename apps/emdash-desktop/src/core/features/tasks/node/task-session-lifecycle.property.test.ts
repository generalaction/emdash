/**
 * Law: for every sequence of task registrations, task teardowns (detach / terminate /
 * archive) and project closes (with tmux on or off) over tasks that may share workspaces,
 * the session plane
 *  - on a project close with tmux enabled only detaches: every agent and tmux session
 *    keeps running and nothing is deactivated on the host;
 *  - otherwise reaps the sessions, and deactivates a workspace on the host exactly when
 *    its last mounted task stops;
 *  - never removes a worktree or workspace: closing the app or a project, and archiving,
 *    keep every workspace on disk (removal belongs to explicit delete only).
 *
 * Guards:
 *  - e2cf772fee: closing a project destroyed the tmux sessions it should have detached.
 *  - 1380e622ea: teardown on app close removed the task worktrees.
 */
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  ProjectProvider,
  type TaskProvider,
} from '@core/features/projects/api/node/project-provider';
import { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';

vi.mock('@core/features/preview-servers/api/node/preview-server-service-instance', () => ({
  previewServerService: { stopForProject: async () => undefined },
}));

const TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const TASKS = ['t0', 't1', 't2', 't3'] as const;
const PROJECTS = ['p0', 'p1'] as const;
const WORKSPACES = ['w0', 'w1'] as const;
type TaskId = (typeof TASKS)[number];
type ProjectId = (typeof PROJECTS)[number];
type Mode = 'detach' | 'terminate' | 'archive';

type Mounted = { project: ProjectId; workspaceId: string };
type Model = { mounted: Map<TaskId, Mounted> };

class Real {
  readonly detached = new Map<TaskId, number>();
  readonly destroyed = new Map<TaskId, number>();
  readonly hostDeactivated: string[] = [];
  readonly removals: string[] = [];
  readonly manager: TaskSessionManager;

  constructor() {
    const registry = {
      deactivateWorkspace: async ({ workspaceId }: { workspaceId: string }) => {
        this.hostDeactivated.push(workspaceId);
        return { success: true as const, data: undefined };
      },
      deleteWorktree: async ({ workspaceId }: { workspaceId: string }) => {
        this.removals.push(`worktree:${workspaceId}`);
        return { success: true as const, data: undefined };
      },
      deleteWorkspace: async ({ workspaceId }: { workspaceId: string }) => {
        this.removals.push(`workspace:${workspaceId}`);
        return { success: true as const, data: undefined };
      },
      cleanArtifacts: async ({ workspaceId }: { workspaceId: string }) => {
        this.removals.push(`artifacts:${workspaceId}`);
        return { success: true as const, data: undefined };
      },
    };
    this.manager = new TaskSessionManager({
      db: {} as never,
      deactivateWorkspaceParticipants: async () => undefined,
      workspaceIdentity: {
        resolve: async (workspaceId: string) => ({
          workspaceId,
          projectId: workspaceId.split(':')[0],
          host: LOCAL_HOST_REF,
          path: `/repo/${workspaceId}`,
        }),
      },
      runtimes: {
        client: async () => ({ success: true as const, data: { workspaceRegistry: registry } }),
      },
    } as never);
  }

  task(taskId: TaskId, taskBranch: string | undefined): TaskProvider {
    const bump = (map: Map<TaskId, number>) => map.set(taskId, (map.get(taskId) ?? 0) + 1);
    return {
      taskId,
      taskBranch,
      sourceBranch: taskBranch && 'main',
      conversations: {
        detachAll: async () => void bump(this.detached),
        destroyAll: async () => void bump(this.destroyed),
      },
    } as unknown as TaskProvider;
  }

  project(projectId: ProjectId, tmux: boolean): ProjectProvider {
    return new ProjectProvider(
      { id: projectId, path: `/repo/${projectId}` } as never,
      {
        kind: 'local',
        settings: { resolveTmux: async () => ({ value: tmux }) },
        repoFacts: { dispose: async () => undefined },
      } as never,
      {} as never,
      { start: () => undefined, stop: () => undefined },
      true,
      {} as never,
      {} as never,
      {} as never,
      this.manager,
      () => undefined
    );
  }
}

type Snapshot = {
  detached: Map<TaskId, number>;
  destroyed: Map<TaskId, number>;
  hostDeactivated: number;
};

function snapshot(real: Real): Snapshot {
  return {
    detached: new Map(real.detached),
    destroyed: new Map(real.destroyed),
    hostDeactivated: real.hostDeactivated.length,
  };
}

/** Checks the effects of stopping `stopped` (all with the same mode) against the model. */
function expectStopped(
  model: Model,
  real: Real,
  before: Snapshot,
  stopped: TaskId[],
  mode: Mode
): void {
  const stoppedSet = new Set(stopped);
  for (const taskId of TASKS) {
    const detachedDelta = (real.detached.get(taskId) ?? 0) - (before.detached.get(taskId) ?? 0);
    const destroyedDelta = (real.destroyed.get(taskId) ?? 0) - (before.destroyed.get(taskId) ?? 0);
    const hit = stoppedSet.has(taskId);
    expect({ taskId, detachedDelta, destroyedDelta }).toEqual({
      taskId,
      detachedDelta: hit && mode === 'detach' ? 1 : 0,
      destroyedDelta: hit && mode !== 'detach' ? 1 : 0,
    });
  }
  const remaining = [...model.mounted.entries()].filter(([taskId]) => !stoppedSet.has(taskId));
  const expectedDeactivations =
    mode === 'detach'
      ? []
      : [...new Set(stopped.map((taskId) => model.mounted.get(taskId)!.workspaceId))]
          .filter((ws) => !remaining.some(([, mounted]) => mounted.workspaceId === ws))
          .sort();
  expect(real.hostDeactivated.slice(before.hostDeactivated).sort()).toEqual(expectedDeactivations);
  // Nothing in the session plane ever removes a workspace.
  expect(real.removals).toEqual([]);
  for (const taskId of stopped) model.mounted.delete(taskId);
  for (const taskId of TASKS) {
    expect(real.manager.getWorkspaceId(taskId)).toBe(model.mounted.get(taskId)?.workspaceId);
  }
}

class Register implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly taskId: TaskId,
    readonly project: ProjectId,
    readonly workspace: (typeof WORKSPACES)[number],
    readonly taskBranch: string | undefined
  ) {}
  check(model: Readonly<Model>): boolean {
    return !model.mounted.has(this.taskId);
  }
  async run(model: Model, real: Real): Promise<void> {
    const workspaceId = `${this.project}:${this.workspace}`;
    await real.manager.registerTask(
      this.taskId,
      { taskProvider: real.task(this.taskId, this.taskBranch), persistData: { workspaceId } },
      this.project
    );
    model.mounted.set(this.taskId, { project: this.project, workspaceId });
    expect(real.manager.getWorkspaceId(this.taskId)).toBe(workspaceId);
  }
  toString(): string {
    return `register(${this.taskId}, ${this.project}:${this.workspace}, branch=${this.taskBranch ?? '-'})`;
  }
}

class Teardown implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly taskId: TaskId,
    readonly mode: Mode
  ) {}
  check(model: Readonly<Model>): boolean {
    return model.mounted.has(this.taskId);
  }
  async run(model: Model, real: Real): Promise<void> {
    const before = snapshot(real);
    const result = await real.manager.teardownTask(this.taskId, this.mode);
    expect(result.success).toBe(true);
    expectStopped(model, real, before, [this.taskId], this.mode);
  }
  toString(): string {
    return `teardown(${this.taskId}, ${this.mode})`;
  }
}

class CloseProject implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly project: ProjectId,
    readonly tmux: boolean
  ) {}
  check(): boolean {
    return true;
  }
  async run(model: Model, real: Real): Promise<void> {
    const before = snapshot(real);
    const stopped = [...model.mounted.entries()]
      .filter(([, mounted]) => mounted.project === this.project)
      .map(([taskId]) => taskId);
    await real.project(this.project, this.tmux).dispose();
    expectStopped(model, real, before, stopped, this.tmux ? 'detach' : 'terminate');
  }
  toString(): string {
    return `closeProject(${this.project}, tmux=${this.tmux})`;
  }
}

const taskArb = fc.constantFrom(...TASKS);
const commandsArb = fc.commands(
  [
    // Worktree tasks carry a task branch; directory tasks do not.
    fc
      .tuple(
        taskArb,
        fc.constantFrom(...PROJECTS),
        fc.constantFrom(...WORKSPACES),
        fc.constantFrom(undefined, 'emdash/task-a', 'feature/x')
      )
      .map(
        ([taskId, project, workspace, taskBranch]) =>
          new Register(taskId, project, workspace, taskBranch)
      ),
    fc
      .tuple(taskArb, fc.constantFrom<Mode>('detach', 'terminate', 'archive'))
      .map(([taskId, mode]) => new Teardown(taskId, mode)),
    fc
      .tuple(fc.constantFrom(...PROJECTS), fc.boolean())
      .map(([project, tmux]) => new CloseProject(project, tmux)),
  ],
  { size: '+1' }
);

describe('task session lifecycle (property)', () => {
  it(
    'detaches on a tmux project close, reaps otherwise, and never removes a workspace',
    async () => {
      await fc.assert(
        fc.asyncProperty(commandsArb, async (commands) => {
          await fc.asyncModelRun(
            () => ({ model: { mounted: new Map() }, real: new Real() }),
            commands
          );
        }),
        { interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8), markInterruptAsFailure: true }
      );
    },
    TIMEOUT_MS
  );
});

import { sshConnectionIdOf } from '@emdash/core/primitives/host/api';
import type { HostFileRef } from '@emdash/core/primitives/path/api';
import { terminalSessionIdentity } from '@emdash/core/runtimes/terminals/api';
import {
  runtimeResolveErrorAsError,
  type RuntimeBroker,
} from '@emdash/core/services/runtime-broker/api';
import { ok, type Result } from '@emdash/shared';
import {
  createLifecycleRegistry,
  KeyedMutex,
  type LifecycleRegistryState,
  type LifecycleRegistryStateChange,
} from '@emdash/shared/concurrency';
import { log } from '@emdash/shared/logger';
import {
  runWithTimeout,
  throwIfAborted,
  TimeoutError,
  waitWithSignal,
  type Clock,
} from '@emdash/shared/scheduling';
import { WireError } from '@emdash/wire/rpc';
import { and, eq, isNull, ne } from 'drizzle-orm';
import type {
  ProvisionResult,
  TaskProvider,
} from '@core/features/projects/api/node/project-provider';
import { getTaskSessionLeaves } from '@core/features/tasks/node/session-targets';
import type { WorkspaceIdentity } from '@core/features/workspaces/api/node/workspace-identity-service';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { HookCore, type Hookable } from '@core/primitives/hooks/api/hookable';
import { makePtySessionId } from '@core/primitives/pty/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { tasks } from '@core/services/app-db/node/schema';

const TASK_TIMEOUT_MS = 600_000;

export type ProvisionTaskError = { type: 'error'; message: string };
type TeardownTaskError =
  | { type: 'timeout'; message: string; timeout: number }
  | { type: 'error'; message: string };

type TeardownMode = 'detach' | 'terminate';

type StoredTask = ProvisionResult & { projectId: string };
type RuntimeStoredTask = StoredTask & {
  runtimeWorkspace?: HostFileRef;
};
type TaskStartInput = { taskId: string; stored: RuntimeStoredTask };
type TaskLifecycleState = LifecycleRegistryState<
  RuntimeStoredTask,
  ProvisionTaskError,
  TeardownTaskError
>;
type TaskLifecycleStateChange = LifecycleRegistryStateChange<
  RuntimeStoredTask,
  ProvisionTaskError,
  TeardownTaskError
>;

export type TaskSessionManagerDependencies = {
  clock?: Clock;
  db: AppDb;
  deactivateWorkspaceParticipants(identity: WorkspaceIdentity): Promise<void>;
  runtimes: RuntimeBroker;
  workspaceIdentity: {
    resolve(workspaceId: string): Promise<WorkspaceIdentity | null>;
  };
};

export type TaskManagerHooks = {
  'task:provisioned': (info: { projectId: string; taskId: string }) => void | Promise<void>;
};

/**
 * Task-level teardown intent. Wider than {@link TeardownMode} because archive needs to
 * reap the running agent like `terminate` while keeping the workspace like `detach`:
 *
 * - `detach`: leave tmux sessions and agent processes running so the task can be
 *   remounted later (used on app/project shutdown when tmux is enabled).
 * - `terminate`: reap tmux sessions + agent processes and destroy the workspace
 *   (worktree removal, teardown script). Used by delete.
 * - `archive`: reap tmux sessions + agent processes like `terminate`, but keep the
 *   workspace/worktree (and the persisted `conversations.session_id`) so the task stays
 *   restorable. Without this, archiving a tmux-backed task leaked its session and agent
 *   process indefinitely (#2689).
 */
export type TaskTeardownMode = TeardownMode | 'archive';

export async function executeTeardown(task: TaskProvider, mode: TaskTeardownMode): Promise<void> {
  if (mode === 'detach') {
    // Keep the tmux sessions and agent processes alive for a later remount.
    await task.conversations.detachAll();
  } else {
    // 'terminate' and 'archive' both reap the tmux sessions and agent processes.
    await task.conversations.destroyAll();
  }
}

/**
 * Ends the sessions of one task on the host its workspace is on, and nothing else: every session
 * is named by a conversation or terminal of the task.
 *
 * The runtimes end what they have started in this run. After a restart a task's tmux sessions
 * are still running while the runtime knows none of them, so they are also ended by the identity
 * stored on them: `<project>:<task>:<leaf>` for a TUI agent and an older terminal, and the
 * workspace-qualified `terminalSessionIdentity` for a terminal.
 *
 * ACP sessions are not tmux sessions and no provider ends them: they are terminated by
 * conversation. A workspace server keeps them running while the app is closed.
 *
 * `stopAgents` also stops the task's TUI agents, for a task that has no provider to do it.
 */
async function endTaskSessions(
  runtimes: RuntimeBroker,
  db: AppDb,
  taskId: string,
  workspace: HostFileRef,
  options: { stopAgents: boolean }
): Promise<void> {
  const leaves = await getTaskSessionLeaves(db, taskId);
  if (leaves.conversations.length === 0 && leaves.terminals.length === 0) return;
  const runtime = await runtimes.client(workspace.host);
  if (!runtime.success) {
    log.warn('TaskManager: could not resolve the runtime to end the sessions of a task', {
      taskId,
      error: runtimeResolveErrorAsError(runtime.error).message,
    });
    return;
  }
  const { acp, terminals, tuiAgents } = runtime.data;
  // A runtime that does not answer is not asked again: each further call would fail too, or
  // wait out its own deadline.
  const answered = async (kind: string, id: string, end: () => Promise<unknown>) => {
    try {
      await end();
      return true;
    } catch (error) {
      log.warn(`TaskManager: could not end ${kind}`, { taskId, id, error: String(error) });
      return !isUnanswered(error);
    }
  };

  // The other runtimes are still asked when one does not answer: on this computer each is a
  // worker of its own.
  for (const { id } of leaves.conversations.filter((conversation) => !conversation.tui)) {
    const terminate = () => acp.terminate({ conversationId: id });
    if (!(await answered('ACP session', id, terminate))) break;
  }
  if (options.stopAgents) {
    for (const { id } of leaves.conversations.filter((conversation) => conversation.tui)) {
      const stop = () => tuiAgents.stop({ conversationId: id });
      if (!(await answered('TUI agent', id, stop))) break;
    }
  }

  const sessionIdentities = leaves.conversations.map((conversation) =>
    makePtySessionId(conversation.projectId, taskId, conversation.id)
  );
  for (const terminal of leaves.terminals) {
    const key = { workspace, id: makePtySessionId(terminal.projectId, taskId, terminal.id) };
    sessionIdentities.push(key.id, terminalSessionIdentity(key));
    // A terminal the runtime has started, or is starting, ends through it: a kill waits for a
    // starting tmux client, whose session would otherwise appear after the kill below.
    if (!(await answered('terminal', terminal.id, () => terminals.kill({ key })))) return;
  }
  await terminals.killTmuxSessions({
    sessionIdentities,
    workspaceLabel: workspace.path.segments.at(-1) ?? 'workspace',
  });
}

function isUnanswered(error: unknown): boolean {
  return error instanceof WireError && (error.code === 'DISCONNECTED' || error.code === 'TIMEOUT');
}

function workspaceRef(identity: WorkspaceIdentity): HostFileRef {
  return hostFileRefFromNativePath(identity.path, sshConnectionIdOf(identity.host));
}

export class TaskSessionManager {
  private readonly _hooks = new HookCore<TaskManagerHooks>((name, e) =>
    log.error(`TaskManager: ${String(name)} hook error`, { error: e })
  );
  private readonly _lifecycle = createLifecycleRegistry<
    TaskStartInput,
    StoredTask,
    ProvisionTaskError,
    TaskTeardownMode,
    TeardownTaskError
  >({
    label: 'task-session-manager',
    keyOf: (input) => input.taskId,
    start: async (input) => ok(input.stored),
    stop: async (taskId, stored, mode) => this.stopTask(taskId, stored, mode ?? 'terminate'),
    onStateChanged: (change) => this.handleLifecycleStateChanged(change),
    onObserverError: ({ error }) => log.error('TaskManager: lifecycle observer error', { error }),
  });
  private readonly _tasksByProject = new Map<string, Set<string>>();
  /** Tasks whose sessions this run has ended, and that it has not mounted again since. */
  private readonly _endedTasks = new Set<string>();
  private readonly _workspaceLifecycle = new KeyedMutex();

  readonly hooks: Hookable<TaskManagerHooks> = this._hooks;

  constructor(private readonly dependencies: TaskSessionManagerDependencies) {}

  withWorkspaceLifecycle<T>(
    workspaceId: string,
    operation: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    throwIfAborted(signal);
    const pending = this._workspaceLifecycle.runExclusive(workspaceId, async () => {
      throwIfAborted(signal);
      return operation();
    });
    return signal ? waitWithSignal(pending, signal) : pending;
  }

  /**
   * Registers a fully-provisioned task into the lifecycle map.
   * Idempotent — if the task is already registered, returns immediately.
   * Fires `task:provisioned` hook for telemetry.
   */
  async registerTask(
    taskId: string,
    result: ProvisionResult & { runtimeWorkspace?: HostFileRef },
    projectId: string
  ): Promise<void> {
    const stored: RuntimeStoredTask = {
      taskProvider: result.taskProvider,
      runtimeWorkspace: result.runtimeWorkspace,
      persistData: { ...result.persistData },
      projectId,
    };

    await this._lifecycle.register(taskId, stored);
    this._endedTasks.delete(taskId);

    const byProject = this._tasksByProject.get(projectId) ?? new Set<string>();
    byProject.add(taskId);
    this._tasksByProject.set(projectId, byProject);

    this._hooks.callHookBackground('task:provisioned', {
      projectId,
      taskId,
    });
  }

  async teardownTask(
    taskId: string,
    mode: TaskTeardownMode = 'terminate',
    workspaceId?: string
  ): Promise<Result<void, TeardownTaskError>> {
    const targetWorkspaceId = this.getWorkspaceId(taskId) ?? workspaceId;
    const stop = async (): Promise<Result<void, TeardownTaskError>> => {
      try {
        if (!this._lifecycle.has(taskId) && targetWorkspaceId && mode !== 'detach') {
          await this.stopUnmountedTask(taskId, targetWorkspaceId);
          return ok();
        }
        return await this._lifecycle.stop(taskId, mode);
      } finally {
        if (mode === 'archive') await this._lifecycle.forceRemove(taskId, 'task archived');
      }
    };
    try {
      return await runWithTimeout(
        (signal) =>
          targetWorkspaceId ? this.withWorkspaceLifecycle(targetWorkspaceId, stop, signal) : stop(),
        { timeoutMs: TASK_TIMEOUT_MS, clock: this.dependencies.clock }
      );
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof TimeoutError
            ? { type: 'timeout', message: error.message, timeout: error.durationMs }
            : { type: 'error', message: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  async teardownAllForProject(projectId: string, mode: TeardownMode): Promise<void> {
    const taskIds = Array.from(this._tasksByProject.get(projectId) ?? []);
    await Promise.all(taskIds.map((id) => this.teardownTask(id, mode)));
  }

  getTask(taskId: string): TaskProvider | undefined {
    return this._lifecycle.get(taskId)?.taskProvider;
  }

  getWorkspaceId(taskId: string): string | undefined {
    return this._lifecycle.get(taskId)?.persistData.workspaceId;
  }

  getPersistData(taskId: string): ProvisionResult['persistData'] | undefined {
    return this._lifecycle.get(taskId)?.persistData;
  }

  private async stopTask(
    taskId: string,
    { taskProvider, persistData, projectId, runtimeWorkspace }: RuntimeStoredTask,
    mode: TaskTeardownMode
  ): Promise<Result<void, TeardownTaskError>> {
    let sessionsEnded = false;
    try {
      if (mode !== 'detach') this._endedTasks.add(taskId);
      await executeTeardown(taskProvider, mode);
      this.removeTaskFromProjectIndex(projectId, taskId);
      const { workspaceId } = persistData;
      const mounted = this.hasOtherMountedTask(taskId, workspaceId);
      // Detach keeps the sessions, and a shared workspace stays active for the other task.
      if (mode === 'detach' && mounted) return ok();
      const identity = await this.dependencies.workspaceIdentity.resolve(workspaceId);
      if (identity) {
        // The host ends the sessions under the workspace path only when no other task uses the
        // workspace; the task's own sessions end either way.
        if (mode !== 'detach') {
          await this.endSessions(taskId, workspaceRef(identity));
          sessionsEnded = true;
        }
        if (!mounted) {
          await this.dependencies.deactivateWorkspaceParticipants(identity);
          // Terminate/archive deactivate on the host (kill sessions + teardown
          // script); detach leaves the workspace active for a later remount.
          if (mode !== 'detach' && !(await this.hasOtherTaskWithSessions(taskId, workspaceId))) {
            await this.deactivateOnHost(identity);
          }
        }
      }
      return ok();
    } catch (e) {
      log.error('TaskManager: failed to teardown task', { taskId, error: String(e) });
      // A detach that failed still keeps the sessions it was asked to keep.
      if (mode !== 'detach' && !sessionsEnded && runtimeWorkspace) {
        await this.endSessions(taskId, runtimeWorkspace);
      }
      return {
        success: false as const,
        error:
          e instanceof TimeoutError
            ? { type: 'timeout', message: e.message, timeout: e.durationMs }
            : { type: 'error', message: e instanceof Error ? e.message : String(e) },
      };
    }
  }

  /**
   * Best-effort host-side deactivation (registry verb: kill sessions + teardown
   * script). An unreachable host or an unregistered workspace only warns — desktop
   * archive can still complete, including when this task was never mounted.
   *
   * The host ends every session under the workspace path, whichever task it belongs to: callers
   * first make sure no other task can have one (`hasOtherMountedTask`,
   * `hasOtherTaskWithSessions`).
   */
  private async deactivateOnHost(identity: WorkspaceIdentity): Promise<void> {
    const client = await this.dependencies.runtimes.client(identity.host);
    if (!client.success) {
      log.warn('TaskManager: could not resolve host for workspace deactivation', {
        workspaceId: identity.workspaceId,
        error: runtimeResolveErrorAsError(client.error).message,
      });
      return;
    }
    const deactivated = await client.data.workspaceRegistry
      .deactivateWorkspace({ workspaceId: identity.workspaceId })
      .catch((error) => ({ success: false as const, error }));
    if (!deactivated.success) {
      log.warn('TaskManager: host workspace deactivation failed', {
        workspaceId: identity.workspaceId,
        error: deactivated.error,
      });
    }
  }

  /**
   * Archive or terminate of a task that is not mounted in this run, which is every task after a
   * restart until it is opened: its sessions can still be running in tmux, and no provider
   * exists to end them.
   */
  private async stopUnmountedTask(taskId: string, workspaceId: string): Promise<void> {
    const identity = await this.dependencies.workspaceIdentity.resolve(workspaceId);
    if (!identity) return;
    this._endedTasks.add(taskId);
    await this.endSessions(taskId, workspaceRef(identity), { stopAgents: true });
    if (this.hasOtherMountedTask(taskId, workspaceId)) return;
    await this.dependencies.deactivateWorkspaceParticipants(identity);
    if (await this.hasOtherTaskWithSessions(taskId, workspaceId)) return;
    await this.deactivateOnHost(identity);
  }

  /** Best effort: an unreachable host or a session that does not end never fails a teardown. */
  private async endSessions(
    taskId: string,
    workspace: HostFileRef,
    options: { stopAgents: boolean } = { stopAgents: false }
  ): Promise<void> {
    const { runtimes, db } = this.dependencies;
    await endTaskSessions(runtimes, db, taskId, workspace, options).catch((error: unknown) => {
      log.warn('TaskManager: could not end every session of the task', {
        taskId,
        error: String(error),
      });
    });
  }

  /**
   * Whether a task that is not mounted can still have sessions on the workspace. After a restart
   * no task is mounted until it is opened, and a detached task is not mounted either, while the
   * sessions of both keep running on the host: every other task on the workspace that is neither
   * archived nor deleted counts, except the ones whose sessions this run has ended.
   */
  private async hasOtherTaskWithSessions(taskId: string, workspaceId: string): Promise<boolean> {
    const active = await this.dependencies.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, workspaceId),
          ne(tasks.id, taskId),
          isNull(tasks.archivedAt),
          isNull(tasks.deletedAt)
        )
      );
    return active.some((task) => !this._endedTasks.has(task.id));
  }

  /** Whether another task mounted in this run uses the workspace. */
  private hasOtherMountedTask(taskId: string, workspaceId: string): boolean {
    for (const taskIds of this._tasksByProject.values()) {
      for (const candidateId of taskIds) {
        if (candidateId === taskId) continue;
        if (this._lifecycle.get(candidateId)?.persistData.workspaceId === workspaceId) return true;
      }
    }
    return false;
  }

  private handleLifecycleStateChanged(change: TaskLifecycleStateChange): void {
    const stored = taskFromState(change.previous);
    if (!stored || !isRemovedState(change.current)) return;

    this.removeTaskFromProjectIndex(stored.projectId, change.key);
  }

  private removeTaskFromProjectIndex(projectId: string, taskId: string): void {
    const byProject = this._tasksByProject.get(projectId);
    byProject?.delete(taskId);
    if (byProject?.size === 0) this._tasksByProject.delete(projectId);
  }
}

function taskFromState(state: TaskLifecycleState): StoredTask | undefined {
  switch (state.kind) {
    case 'ready':
    case 'stopping':
    case 'stop-failed':
      return state.value;
    case 'idle':
    case 'starting':
    case 'start-failed':
    case 'disposed':
      return undefined;
  }
}

function isRemovedState(state: TaskLifecycleState): boolean {
  return state.kind === 'idle' || state.kind === 'disposed';
}

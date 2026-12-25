import { nativePathIdentityKey } from '@emdash/core/primitives/path/api';
import { err, isDeepEqual, ok, type Result as SharedResult } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { toast } from '@emdash/ui/react/primitives';
import { createLiveJobReplicaCache, LiveJobFailedError } from '@emdash/wire/live';
import { optimistic, remote, type OptimisticView, type RemoteModel } from '@emdash/wire/state';
import { makeObservable, observable, runInAction, toJS } from 'mobx';
import { match } from 'ts-pattern';
import { openFileStore } from '@core/features/editor/api/browser/open-file-store/open-file-store';
import { PROJECT_LIVE_ACCESS_REQUIRED_MESSAGE } from '@core/features/projects/api/attachments';
import type { ProjectHostAccess } from '@core/features/projects/api/browser/stores/project-context';
import {
  getProjectStore,
  projectData,
} from '@core/features/projects/api/browser/stores/project-selectors';
import type { ProjectSettingsStore } from '@core/features/projects/api/browser/stores/project-settings-store';
import type { ProjectHostObservation } from '@core/features/projects/api/host-observation';
import { projectViewDef } from '@core/features/projects/contributions/views';
import {
  formatFetchErrorDetail,
  formatPushErrorDetail,
} from '@core/features/source-control/api/git-error-messages';
import { tasksWireContract } from '@core/features/tasks/api';
import {
  createUnprovisionedTask,
  createUnregisteredTask,
  type TaskStore,
  type TaskStoreMutations,
} from '@core/features/tasks/api/browser/stores/task-store';
import { taskSubject } from '@core/features/tasks/contributions/subject';
import { workspacesWireContract, type WorkspaceError } from '@core/features/workspaces/api';
import { getWorkspacesWireClient } from '@core/features/workspaces/api/browser/client';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import type { LinkedIssue } from '@core/primitives/linked-issues/api';
import { log } from '@core/primitives/logging/browser/logger';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import { reconcileKeyedEntities } from '@core/primitives/reconcile/browser/keyed-entity-reconciler';
import type { ScopedStoreLookup } from '@core/primitives/scoped-stores/browser';
import {
  isProvisioned,
  isRegistered,
  isUnprovisioned,
  isUnregistered,
  type RegisteredTaskData,
} from '@core/primitives/task-state/browser/task-state';
import type {
  CreateTaskError,
  CreateTaskParams,
  CreateTaskWarning,
  DeleteTaskOptions,
  RenameTaskError,
  RenameTaskSuccess,
  TaskLifecycleStatus,
  TaskListData,
  TaskListRow,
  TaskStatsData,
} from '@core/primitives/tasks/api';
import { observeReadableInAction } from '@core/primitives/wire/browser/mobx-readable';
import { getTasksWireClient } from '../client';

type TaskMutationInvocation<Data, Error> = {
  result: SharedResult<{ data: Data; cursors: unknown[] }, Error>;
  settled: Promise<void>;
};

type TaskListRemoteMember = ReturnType<RemoteModel<typeof tasksWireContract.taskList>>;

export type TaskProvisionOutcome =
  | { kind: 'active'; disposition: 'activated' | 'already-active' }
  | { kind: 'deferred'; reason: 'host-unavailable' }
  | { kind: 'skipped'; reason: 'task-missing' | 'task-not-provisionable' }
  | { kind: 'failed'; message: string };

function formatCreateTaskError(error: CreateTaskError, opts?: { isSshProject?: boolean }): string {
  return match(error)
    .with({ type: 'project-not-found' }, () => 'Project not found.')
    .with({ type: 'project-unavailable' }, (e) => e.message)
    .with(
      { type: 'initial-commit-required' },
      () => 'Create an initial commit to enable branch-based tasks.'
    )
    .with({ type: 'branch-create-failed' }, (e) => {
      switch (e.error.type) {
        case 'already_exists':
          return `Branch "${e.error.branch}" already exists. Try a different task name.`;
        case 'fetch_failed':
          return `Could not update "${e.error.remote}/${e.error.branch}" before creating the task: ${formatFetchErrorDetail(e.error.error, opts)}`;
        case 'invalid_base':
          return `Source branch "${e.error.from}" is not a valid base. Check that it exists locally or on the selected remote.`;
        case 'invalid_name':
          return `Branch "${e.error.branch}" is not a valid branch name.`;
        default:
          return `Could not create branch "${e.branch}": ${e.error.message}`;
      }
    })
    .with(
      { type: 'branch-not-found' },
      (e) =>
        `Branch "${e.branch}" was not found locally or on the remote. Make sure the PR branch exists.`
    )
    .with({ type: 'worktree-setup-failed' }, (e) =>
      e.message
        ? `Could not set up the worktree for branch "${e.branch}": ${e.message}`
        : `Could not set up the worktree for branch "${e.branch}".`
    )
    .with({ type: 'provision-failed' }, (e) => e.message)
    .with({ type: 'provision-timeout' }, (e) => `Provisioning timed out after ${e.timeoutMs}ms.`)
    .with({ type: 'workspace-unavailable' }, (e) => e.message)
    .with({ type: 'workspace-tombstone-pending' }, (e) => e.message)
    .exhaustive();
}

function formatProvisionWorkspaceError(error: WorkspaceError): string {
  return error.message || `Workspace provisioning failed (${error.type}).`;
}

function formatCreateTaskWarning(warning: CreateTaskWarning): string {
  return match(warning)
    .with({ type: 'branch-publish-failed' }, (w) => {
      const detail = formatPushErrorDetail(w.error);
      return `Failed to publish branch "${w.branch}" to "${w.remote}": ${detail}`;
    })
    .exhaustive();
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function throwIfMutationFailed(result: SharedResult<unknown, unknown>): void {
  if (!result.success) throw new Error(formatErrorMessage(result.error));
}

export function wireErrorToWorkspaceError(error: unknown): WorkspaceError {
  const payload =
    error instanceof LiveJobFailedError && error.error !== undefined ? error.error : error;
  if (
    typeof payload === 'object' &&
    payload !== null &&
    typeof (payload as { type?: unknown }).type === 'string' &&
    typeof (payload as { message?: unknown }).message === 'string'
  ) {
    return payload as WorkspaceError;
  }
  return {
    type: 'workspace-wire-error',
    message: payload instanceof Error ? payload.message : String(payload),
  };
}

export class TaskManagerStore {
  private readonly failedCreateParams = new Map<string, CreateTaskParams>();
  private readonly projectId: string;
  private readonly _settingsStore: ProjectSettingsStore;
  private _loadPromise: Promise<void> | null = null;
  private _teardownPromises = new Map<string, Promise<void>>();
  private _provisionPromises = new Map<string, Promise<TaskProvisionOutcome>>();
  private readonly _taskListScope: Scope = createScope({ label: 'task-list-replica' });
  private _taskListRemote: RemoteModel<typeof tasksWireContract.taskList> | null = null;
  private _taskStatsRemote: RemoteModel<typeof tasksWireContract.taskStats> | null = null;
  private _taskListView: OptimisticView<TaskListData> | null = null;
  private _taskListData: TaskListData | null = null;
  private _taskStats: TaskStatsData = { byWorkspaceId: {}, observedAt: null };
  private _taskListAttemptScope: Scope | null = null;
  private readonly _taskMutations: TaskStoreMutations = {
    rename: (task, name) => this._renameTask(task, name),
    updateStatus: (task, status) => this._updateTaskStatus(task, status),
    setPinned: (task, isPinned) => this._setTaskPinned(task, isPinned),
    updateLinkedIssue: (task, issue) => this._updateLinkedIssue(task, issue),
    convertAutomationTask: (task) => this._convertAutomationTask(task),
  };

  tasks = observable.map<string, TaskStore>();

  constructor(
    projectId: string,
    settingsStore: ProjectSettingsStore,
    private readonly host: ProjectHostAccess,
    private readonly projectStores?: ScopedStoreLookup
  ) {
    this.projectId = projectId;
    this._settingsStore = settingsStore;
    makeObservable(this, { tasks: observable });
  }

  get taskStatsObservation(): ProjectHostObservation<TaskStatsData> {
    const observedAt = this._taskStats.observedAt;
    return this.host.observe(
      observedAt == null
        ? { kind: 'never-observed' }
        : { kind: 'observed', value: this._taskStats, observedAt }
    );
  }

  loadTasks(): Promise<void> {
    if (!this._loadPromise) {
      this._loadPromise = this._ensureTaskListModels().catch((e) => {
        log.error('Error loading tasks', { error: e });
        this._loadPromise = null;
      });
    }
    return this._loadPromise;
  }

  private async _ensureTaskListModels(): Promise<void> {
    if (this._taskListView) return;
    const attemptScope = this._taskListScope.child('task-list-models');
    const client = await getTasksWireClient();
    const taskListRemote = remote(tasksWireContract.taskList, client.taskList, {
      scope: attemptScope,
      lingerMs: 15_000,
    });
    const taskStatsRemote = remote(tasksWireContract.taskStats, client.taskStats, {
      scope: attemptScope,
      lingerMs: 15_000,
    });
    this._taskListRemote = taskListRemote;
    this._taskStatsRemote = taskStatsRemote;
    const taskListMember = this._taskListRemote({ projectId: this.projectId });
    const taskStatsMember = this._taskStatsRemote({ projectId: this.projectId });
    const taskListView = optimistic(taskListMember.states.list);
    this._taskListView = taskListView;

    const ready = new Promise<void>((resolve, reject) => {
      let resolved = false;
      observeReadableInAction(
        taskListView,
        (current) => {
          if (current.status === 'error') {
            reject(current.error);
            return;
          }
          if (!current.value) return;
          this._taskListData = current.value;
          const reconciled = this._reconcileTaskRows(current.value.tasks);
          if (!resolved) {
            resolved = true;
            void reconciled.then(resolve, reject);
          }
        },
        { scope: attemptScope }
      );
    });
    observeReadableInAction(
      taskStatsMember.states.stats,
      (current) => {
        if (!current.value) return;
        const previousStats = this._taskStats;
        this._taskStats = current.value;
        this._applyTaskStats(previousStats, current.value);
      },
      { scope: attemptScope }
    );
    try {
      await ready;
      this._taskListAttemptScope = attemptScope;
    } catch (error) {
      if (this._taskListRemote === taskListRemote) this._taskListRemote = null;
      if (this._taskStatsRemote === taskStatsRemote) this._taskStatsRemote = null;
      if (this._taskListView === taskListView) this._taskListView = null;
      this._taskListData = null;
      await taskListRemote.dispose();
      await taskStatsRemote.dispose();
      await attemptScope.dispose();
      throw error;
    }
  }

  private async _reconcileTaskRows(rows: readonly TaskListRow[]): Promise<void> {
    const activeTaskReady: Promise<void>[] = [];
    reconcileKeyedEntities({
      rows,
      stores: this.tasks,
      getRowId: (row) => row.id,
      create: (row) => {
        const task = this._taskFromRow(row);
        const store = createUnprovisionedTask(task, this.projectStores, this._taskMutations);
        store.setWorkspaceProjection(
          task.workspaceId ? this._taskStats.workspaceById?.[task.workspaceId] : undefined
        );
        if (row.activeWorkspace) {
          store.transitionToProvisioned(
            task,
            row.activeWorkspace.path,
            row.activeWorkspace.workspaceId,
            row.activeWorkspace.sshConnectionId
          );
          activeTaskReady.push(
            store.ready().then(() => {
              if (this.tasks.get(task.id) === store && isProvisioned(store)) store.activate();
            })
          );
        }
        return store;
      },
      update: (current, row) => {
        const task = this._taskFromRow(row);
        if (isRegistered(current) && current.data.archivedAt && !task.archivedAt) {
          current.restoreOperationalStores();
        }
        current.setWorkspaceProjection(
          task.workspaceId ? this._taskStats.workspaceById?.[task.workspaceId] : undefined
        );
        if (isUnregistered(current)) {
          this.failedCreateParams.delete(task.id);
          current.transitionToUnprovisioned(task);
        }
        if (row.activeWorkspace) {
          if (isProvisioned(current)) {
            const { path, workspaceId, sshConnectionId } = row.activeWorkspace;
            if (
              current.workspacePath === null ||
              nativePathIdentityKey(current.workspacePath) !== nativePathIdentityKey(path) ||
              current.workspaceId !== workspaceId ||
              current.workspaceSshConnectionId !== sshConnectionId
            ) {
              current.refreshWorkspaceBinding(task, path, workspaceId, sshConnectionId);
            }
          } else {
            current.transitionToProvisioned(
              task,
              row.activeWorkspace.path,
              row.activeWorkspace.workspaceId,
              row.activeWorkspace.sshConnectionId
            );
            activeTaskReady.push(
              current.ready().then(() => {
                if (this.tasks.get(task.id) === current && isProvisioned(current))
                  current.activate();
              })
            );
          }
        }
        if (!isDeepEqual(current.data, task)) current.data = task;
      },
      shouldKeepMissing: (_taskId, task) => isUnregistered(task),
      remove: (task, taskId) => {
        task.dispose();
        getNavigation().invalidateSubject(taskSubject({ taskId }));
      },
    });
    await Promise.all(activeTaskReady);
  }

  private _taskFromRow(row: TaskListRow): RegisteredTaskData {
    const { activeWorkspace: _activeWorkspace, ...taskRow } = row;
    const git = row.workspaceId ? this._taskStats.byWorkspaceId[row.workspaceId] : undefined;
    return {
      ...taskRow,
      workspaceGit: git,
    };
  }

  private _applyTaskStats(previous: TaskStatsData, next: TaskStatsData): void {
    const changedWorkspaceIds = new Set<string>();
    for (const workspaceId of new Set([
      ...Object.keys(previous.byWorkspaceId),
      ...Object.keys(next.byWorkspaceId),
      ...Object.keys(previous.workspaceById ?? {}),
      ...Object.keys(next.workspaceById ?? {}),
    ])) {
      if (
        !isDeepEqual(previous.byWorkspaceId[workspaceId], next.byWorkspaceId[workspaceId]) ||
        !isDeepEqual(previous.workspaceById?.[workspaceId], next.workspaceById?.[workspaceId])
      ) {
        changedWorkspaceIds.add(workspaceId);
      }
    }
    if (changedWorkspaceIds.size === 0) return;

    runInAction(() => {
      for (const task of this.tasks.values()) {
        if (!isRegistered(task)) continue;
        const workspaceId = task.data.workspaceId;
        if (!workspaceId || !changedWorkspaceIds.has(workspaceId)) continue;
        const workspaceGit = next.byWorkspaceId[workspaceId];
        if (!isDeepEqual(task.data.workspaceGit, workspaceGit)) {
          task.data = { ...task.data, workspaceGit };
        }
        task.setWorkspaceProjection(next.workspaceById?.[workspaceId]);
      }
    });
  }

  canRetryFailedCreate(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    return (
      !!task &&
      isUnregistered(task) &&
      task.phase === 'create-error' &&
      this.failedCreateParams.has(taskId)
    );
  }

  dismissFailedCreate(taskId: string): void {
    const task = this.tasks.get(taskId);
    if (!task || !isUnregistered(task) || task.phase !== 'create-error') return;
    this.failedCreateParams.delete(taskId);
    runInAction(() => {
      this.tasks.delete(taskId);
      task.dispose();
    });
    this._leaveTaskView(taskId);
  }

  async retryFailedCreate(taskId: string): Promise<void> {
    if (!this.canRetryFailedCreate(taskId)) return;
    const params = this.failedCreateParams.get(taskId);
    if (params) await this.createTask(params);
  }

  async createTask(params: CreateTaskParams) {
    if (!this.host.requireLive().success) {
      throw new Error(PROJECT_LIVE_ACCESS_REQUIRED_MESSAGE);
    }
    const existing = this.tasks.get(params.id);
    if (existing && (!isUnregistered(existing) || existing.phase !== 'create-error')) return;
    const wireParams = JSON.parse(JSON.stringify(toJS(params))) as CreateTaskParams;
    const { taskConfig } = wireParams;
    const task =
      existing ??
      createUnregisteredTask(
        {
          id: params.id,
          lastInteractedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          name: taskConfig.name,
          status: taskConfig.initialStatus ?? 'in_progress',
          statusChangedAt: new Date().toISOString(),
          isPinned: false,
          type: 'task',
        },
        this.projectId,
        this.projectStores,
        this._taskMutations
      );
    runInAction(() => {
      task.phase = 'creating';
      task.errorMessage = undefined;
      this.tasks.set(params.id, task);
    });

    const result = await getTasksWireClient()
      .then(async (client) => {
        const result = await client.createTask(wireParams);
        if (!result.success) {
          throw new Error(
            formatCreateTaskError(result.error, {
              isSshProject: projectData(getProjectStore(this.projectId))?.type === 'ssh',
            })
          );
        }
        return result.data;
      })
      .catch((e: unknown) => {
        if (this.tasks.get(params.id) === task && isUnregistered(task)) {
          this.failedCreateParams.set(params.id, wireParams);
          runInAction(() => {
            task.phase = 'create-error';
            task.errorMessage = e instanceof Error ? e.message : String(e);
          });
        }
        throw e;
      });

    this.failedCreateParams.delete(params.id);
    if (this.tasks.get(params.id) !== task) return;
    runInAction(() => {
      if (this.tasks.get(params.id) === task && isUnregistered(task)) {
        task.transitionToUnprovisioned(result.task, 'provision');
        if (
          params.workspaceConfig.workspace.kind === 'repository-instance' &&
          result.task.workspaceId
        ) {
          task.workspaceId = result.task.workspaceId;
        }
      }
    });

    this._settingsStore.pageData.invalidate();

    if (result.warning) {
      toast.error(formatCreateTaskWarning(result.warning));
    }

    await this.provisionTask(params.id);
  }

  async provisionTask(taskId: string): Promise<TaskProvisionOutcome> {
    const inFlight = this._provisionPromises.get(taskId);
    if (inFlight) return inFlight;

    const knownTask = this.tasks.get(taskId);
    if (knownTask && isProvisioned(knownTask)) {
      return { kind: 'active', disposition: 'already-active' };
    }
    if (!this.host.requireLive().success) {
      return { kind: 'deferred', reason: 'host-unavailable' };
    }

    await this.loadTasks();

    const loadedInFlight = this._provisionPromises.get(taskId);
    if (loadedInFlight) return loadedInFlight;

    const task = this.tasks.get(taskId);
    if (!task) return { kind: 'skipped', reason: 'task-missing' };
    if (isProvisioned(task)) return { kind: 'active', disposition: 'already-active' };
    if (!isUnprovisioned(task)) {
      return { kind: 'skipped', reason: 'task-not-provisionable' };
    }

    runInAction(() => {
      task.phase = 'provision';
      task.errorMessage = undefined;
    });

    const promise = this._doProvision(taskId)
      .catch((error): TaskProvisionOutcome => {
        const message = formatErrorMessage(error);
        log.error('Unexpected error provisioning task', {
          projectId: this.projectId,
          taskId,
          error,
        });
        runInAction(() => {
          const current = this.tasks.get(taskId);
          if (current && isUnprovisioned(current)) {
            current.phase = 'provision-error';
            current.errorMessage = message;
          }
        });
        return { kind: 'failed', message };
      })
      .finally(() => {
        this._provisionPromises.delete(taskId);
      });

    this._provisionPromises.set(taskId, promise);
    return promise;
  }

  private async _doProvision(taskId: string): Promise<TaskProvisionOutcome> {
    const task = this.tasks.get(taskId);
    if (!task) return { kind: 'skipped', reason: 'task-missing' };
    if (!isUnprovisioned(task)) {
      return isProvisioned(task)
        ? { kind: 'active', disposition: 'already-active' }
        : { kind: 'skipped', reason: 'task-not-provisionable' };
    }

    const wsId = task.data.workspaceId;
    if (!wsId) {
      const message = 'This task does not have a workspace record and cannot be opened.';
      runInAction(() => {
        const current = this.tasks.get(taskId);
        if (current && isUnprovisioned(current)) {
          current.phase = 'provision-error';
          current.errorMessage = message;
        }
      });
      return { kind: 'failed', message };
    }

    // Activation gates on registry/outbox state, then assembles and registers the task session.
    const client = await getWorkspacesWireClient();
    const jobs = createLiveJobReplicaCache(workspacesWireContract.provision, client.provision);
    const lease = await jobs.start({ workspaceId: wsId, taskId });
    const job = await lease.ready();

    let result:
      | { success: true; data: Awaited<typeof job.result> }
      | { success: false; error: WorkspaceError };
    try {
      result = { success: true, data: await job.result };
    } catch (error) {
      result = { success: false, error: wireErrorToWorkspaceError(error) };
    } finally {
      await lease.release();
      await jobs.dispose();
    }

    if (!result.success) {
      const message = formatProvisionWorkspaceError(result.error);
      runInAction(() => {
        const current = this.tasks.get(taskId);
        if (current && isUnprovisioned(current)) {
          current.phase = 'provision-error';
          current.errorMessage = message;
        }
      });
      return { kind: 'failed', message };
    }

    const taskBeforeTransition = this.tasks.get(taskId);
    if (taskBeforeTransition && isUnprovisioned(taskBeforeTransition)) {
      await taskBeforeTransition.ready();
    }

    const activated = runInAction(() => {
      const current = this.tasks.get(taskId);
      if (current && isUnprovisioned(current)) {
        current.transitionToProvisioned(
          { ...current.data, lastInteractedAt: new Date().toISOString() },
          result.data.path,
          result.data.workspaceId,
          result.data.sshConnectionId ?? undefined
        );
        current.activate();
        return true;
      }
      return false;
    });
    if (activated) return { kind: 'active', disposition: 'activated' };

    const current = this.tasks.get(taskId);
    return current && isProvisioned(current)
      ? { kind: 'active', disposition: 'already-active' }
      : { kind: 'skipped', reason: current ? 'task-not-provisionable' : 'task-missing' };
  }

  private async _doHandleProvisioned(
    taskId: string,
    path: string,
    workspaceId: string,
    sshConnectionId?: string
  ): Promise<void> {
    const taskBeforeTransition = this.tasks.get(taskId);
    if (taskBeforeTransition && isUnprovisioned(taskBeforeTransition)) {
      await taskBeforeTransition.ready();
    }
    runInAction(() => {
      const current = this.tasks.get(taskId);
      if (current && isUnprovisioned(current)) {
        current.transitionToProvisioned(
          { ...current.data, lastInteractedAt: new Date().toISOString() },
          path,
          workspaceId,
          sshConnectionId
        );
        current.activate();
      }
    });
  }

  async teardownTask(taskId: string): Promise<void> {
    if (!this.host.requireLive().success) return;
    const inFlight = this._teardownPromises.get(taskId);
    if (inFlight) return inFlight;

    const task = this.tasks.get(taskId);
    if (!task) return;

    runInAction(() => {
      const current = this.tasks.get(taskId);
      if (!current) return;
      if (isProvisioned(current)) {
        current.transitionToUnprovisioned({ ...current.data }, 'teardown');
      } else if (isUnprovisioned(current)) {
        current.phase = 'teardown';
      }
    });

    const promise = getTasksWireClient()
      .then((client) => client.teardownTask({ projectId: this.projectId, taskId }))
      .then((result) => {
        throwIfMutationFailed(result);
        runInAction(() => {
          const current = this.tasks.get(taskId);
          if (current && isUnprovisioned(current)) {
            current.phase = 'idle';
          }
        });
      })
      .catch((err: unknown) => {
        runInAction(() => {
          const current = this.tasks.get(taskId);
          if (current && isUnprovisioned(current)) {
            current.phase = 'teardown-error';
          }
        });
        throw err;
      })
      .finally(() => {
        this._teardownPromises.delete(taskId);
      });

    this._teardownPromises.set(taskId, promise);
    return promise;
  }

  async setTaskPinned(taskId: string, isPinned: boolean): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) return;
    await task.setPinned(isPinned);
  }

  private async _renameTask(
    task: RegisteredTaskData,
    name: string
  ): Promise<SharedResult<RenameTaskSuccess, RenameTaskError>> {
    const result = await this._runTaskListMutation(
      (member) => member.mutations.rename,
      { taskId: task.id, newName: name },
      (draft) => {
        const target = draft.tasks.find((candidate) => candidate.id === task.id);
        if (target) target.name = name;
      }
    );
    if (!result.success) return err(result.error);
    return ok(result.data.data);
  }

  private async _updateTaskStatus(
    task: RegisteredTaskData,
    status: TaskLifecycleStatus
  ): Promise<void> {
    const changedAt = new Date().toISOString();
    const result = await this._runTaskListMutation(
      (member) => member.mutations.setStatus,
      { taskId: task.id, status },
      (draft) => {
        const target = draft.tasks.find((candidate) => candidate.id === task.id);
        if (!target) return;
        target.status = status;
        target.statusChangedAt = changedAt;
      }
    );
    throwIfMutationFailed(result);
  }

  private async _setTaskPinned(task: RegisteredTaskData, isPinned: boolean): Promise<void> {
    const result = await this._runTaskListMutation(
      (member) => member.mutations.setPinned,
      { taskId: task.id, isPinned },
      (draft) => {
        const target = draft.tasks.find((candidate) => candidate.id === task.id);
        if (target) target.isPinned = isPinned;
      }
    );
    throwIfMutationFailed(result);
  }

  private async _updateLinkedIssue(task: RegisteredTaskData, issue?: LinkedIssue): Promise<void> {
    const result = await this._runTaskListMutation(
      (member) => member.mutations.setLinkedIssue,
      { taskId: task.id, issue },
      (draft) => {
        const target = draft.tasks.find((candidate) => candidate.id === task.id);
        if (target) target.linkedIssue = issue;
      }
    );
    throwIfMutationFailed(result);
  }

  private async _convertAutomationTask(task: RegisteredTaskData): Promise<void> {
    const result = await this._runTaskListMutation(
      (member) => member.mutations.convertAutomation,
      { taskId: task.id },
      (draft) => {
        const target = draft.tasks.find((candidate) => candidate.id === task.id);
        if (target) target.type = 'task';
      }
    );
    throwIfMutationFailed(result);
  }

  async archiveTask(taskId: string): Promise<void> {
    const currentTask = this.tasks.get(taskId);
    if (!currentTask || !isRegistered(currentTask)) return;
    const archivedAt = new Date().toISOString();
    const result = await this._runTaskListMutation(
      (member) => member.mutations.archive,
      { taskId },
      (draft) => {
        const target = draft.tasks.find((candidate) => candidate.id === taskId);
        if (target) target.archivedAt = archivedAt;
      }
    );
    throwIfMutationFailed(result);

    runInAction(() => {
      const task = this.tasks.get(taskId);
      if (task && isRegistered(task)) {
        task.transitionToDryUnprovisioned({ ...task.data }, 'idle');
      }
    });
    this._leaveTaskView(taskId);
  }

  private _leaveTaskView(taskId: string): void {
    const navigation = getNavigation();
    const current = navigation.currentRef;
    if (current.viewId === 'task' && (current.params as { taskId?: string }).taskId === taskId) {
      navigation.navigate(projectViewDef({ projectId: this.projectId }));
    }
    navigation.invalidateSubject(taskSubject({ taskId }));
  }

  async restoreTask(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task || !isRegistered(task)) return;
    const result = await this._runTaskListMutation(
      (member) => member.mutations.restore,
      { taskId },
      (draft) => {
        const target = draft.tasks.find((candidate) => candidate.id === taskId);
        if (target) target.archivedAt = undefined;
      }
    );
    throwIfMutationFailed(result);
  }

  private async _taskListMutationContext(): Promise<{
    member: TaskListRemoteMember;
    view: OptimisticView<TaskListData>;
  }> {
    await this.loadTasks();
    if (!this._taskListRemote || !this._taskListView) {
      throw new Error('Task list model is unavailable');
    }
    return {
      member: this._taskListRemote({ projectId: this.projectId }),
      view: this._taskListView,
    };
  }

  private async _runTaskListMutation<Input, Data, Error>(
    selectMutation: (
      member: TaskListRemoteMember
    ) => (
      input: Input,
      options: { mutationId: string }
    ) => Promise<TaskMutationInvocation<Data, Error>>,
    input: Input,
    recipe: (draft: TaskListData) => void
  ): Promise<SharedResult<{ data: Data; cursors: unknown[] }, Error>> {
    const { member, view } = await this._taskListMutationContext();
    return await view.run(selectMutation(member), input, recipe);
  }

  async deleteTask(taskId: string, opts?: DeleteTaskOptions): Promise<void> {
    return this.deleteTasks([taskId], opts);
  }

  async deleteTasks(taskIds: string[], opts?: DeleteTaskOptions): Promise<void> {
    const removed = new Map<string, TaskStore>();
    const tasksClient = await getTasksWireClient();

    runInAction(() => {
      for (const id of taskIds) {
        const t = this.tasks.get(id);
        if (t) {
          removed.set(id, t);
          this.tasks.delete(id);
        }
      }
    });

    // Until the host answers, any of them may still exist.
    let notDeleted = new Map(removed);
    try {
      const { worktreeErrors, removedWorktreeTaskIds, failures } = await tasksClient.deleteTasks({
        projectId: this.projectId,
        taskIds,
        options: opts,
      });
      const failedIds = new Set(failures.map(({ taskId }) => taskId));
      notDeleted = new Map([...removed].filter(([id]) => failedIds.has(id)));
      for (const description of worktreeErrors) {
        toast.error('Worktree not removed', { description });
      }
      // Unsaved edits can no longer be saved only where the worktree is gone from disk. The
      // host removes a worktree only when no other task, archived ones included, uses it.
      for (const id of removedWorktreeTaskIds) {
        const task = removed.get(id);
        if (!task?.workspacePath) continue;
        openFileStore.discardUnder(
          hostFileRefFromNativePath(task.workspacePath, task.workspaceSshConnectionId)
        );
      }
      for (const [id, task] of removed) {
        if (failedIds.has(id)) continue;
        task.dispose();
        this.failedCreateParams.delete(id);
        getNavigation().invalidateSubject(taskSubject({ taskId: id }));
      }
      if (failures.length > 0) {
        throw new Error([...new Set(failures.map(({ message }) => message))].join('\n'));
      }
    } catch (e) {
      runInAction(() => {
        notDeleted.forEach((t, id) => {
          this.tasks.set(id, t);
        });
      });
      toast.error(`Could not delete ${notDeleted.size === 1 ? 'task' : 'tasks'}`, {
        description: formatErrorMessage(e),
      });
      throw e;
    }
  }

  dispose(): void {
    this.failedCreateParams.clear();
    for (const task of this.tasks.values()) {
      task.dispose();
    }
    this.tasks.clear();
    void this._taskListScope.dispose();
    void this._taskListAttemptScope?.dispose();
    void this._taskListRemote?.dispose();
    void this._taskStatsRemote?.dispose();
  }
}

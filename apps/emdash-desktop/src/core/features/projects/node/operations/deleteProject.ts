import type { HostRef } from '@emdash/core/primitives/host/api';
import { err, ok, type Result } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { AutomationsService } from '@core/features/automations/api/node/automations-service';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import { projectSubject } from '@core/features/projects/contributions/subject';
import {
  killTaskSessions,
  type TaskSessionCleanup,
} from '@core/features/tasks/api/node/task-session-cleanup';
import { taskSubject } from '@core/features/tasks/contributions/subject';
import { operationHostRef } from '@core/features/workspaces/api/node/operation-host-ref';
import {
  removeProjectWorkspace,
  type WorkspaceRemovalBroker,
} from '@core/features/workspaces/api/node/operations/workspace-removal';
import {
  liveWorkspaces,
  workspaceRegistryTable as workspaces,
} from '@core/features/workspaces/api/node/registry';
import type { TelemetryService } from '@core/primitives/telemetry/api/telemetry';
import type { MutationError } from '@core/primitives/wire/api/mutations';
import type { AppDb } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { projects, tasks, type WorkspaceRow } from '@core/services/app-db/node/schema';
import type { MementosRuntimeClient } from '@core/services/runtime-broker/api/clients';

/**
 * Project deletion as plain desktop code (operation-log retirement spec §3, §7): the
 * project row tombstones first (so concurrent creation sees "project deleting"), the
 * desktop-local cascade — per-task session kill and row purge — completes immediately,
 * and the host-artifact halves ride the workspace removal surface: reachable
 * provenance worktrees remove through the fail-fast verb, unreachable ones get durable
 * deletion tombstones for the reconcile sweep (ADR 0006). Nothing submits to the
 * operations kernel.
 */

export type ProjectDeletionResult = Result<void, MutationError>;

export type ProjectDeletionDependencies = {
  db: AppDb;
  runtimes: WorkspaceRemovalBroker;
  automations: Pick<AutomationsService, 'removeProjectDeployments'>;
  getMementosRuntimeClient(): Promise<MementosRuntimeClient>;
  logger: Logger;
  projects: Pick<ProjectAttachmentManager, 'invalidate'>;
  pullRequests: { deleteProjectData(projectId: string): Promise<void> };
  sessionCleanup: TaskSessionCleanup;
  telemetry: Pick<TelemetryService, 'capture'>;
};

/** Project ids with a deletion running in this process; a second call is refused. */
const deletionsInFlight = new Set<string>();

/**
 * Deletes a project, or finishes the deletion of one already tombstoned (an earlier
 * attempt failed or the process died). Every step after the tombstone is safe to run
 * again, and the tombstoned row stays until the last step, so a retry finds it.
 */
export async function deleteProject(
  dependencies: ProjectDeletionDependencies,
  projectId: string
): Promise<ProjectDeletionResult> {
  if (deletionsInFlight.has(projectId)) {
    return err({ type: 'project-deleting', message: 'Project is already being deleted.' });
  }
  deletionsInFlight.add(projectId);
  try {
    return await runProjectDeletion(dependencies, projectId);
  } finally {
    deletionsInFlight.delete(projectId);
  }
}

/** Finishes every deletion an earlier run tombstoned but did not complete. Never throws. */
export async function resumeProjectDeletions(
  dependencies: ProjectDeletionDependencies
): Promise<void> {
  const pending = await dependencies.db
    .select({ id: projects.id })
    .from(projects)
    .where(isNotNull(projects.deletedAt));
  for (const { id } of pending) {
    const failure = await deleteProject(dependencies, id).then(
      (result) => (result.success ? undefined : result.error.message),
      (error: unknown) => String(error)
    );
    if (failure) {
      dependencies.logger.warn('deleteProject: could not finish an interrupted deletion', {
        projectId: id,
        error: failure,
      });
    }
  }
}

async function runProjectDeletion(
  dependencies: ProjectDeletionDependencies,
  projectId: string
): Promise<ProjectDeletionResult> {
  const { db } = dependencies;
  const createdAt = Date.now();
  const [project] = await db
    .select({
      id: projects.id,
      name: projects.name,
      deletedAt: projects.deletedAt,
      repositoryWorkspaceId: projects.repositoryWorkspaceId,
      repositoryLocation: workspaces.location,
      repositorySshConnectionId: workspaces.sshConnectionId,
    })
    .from(projects)
    .leftJoin(workspaces, eq(workspaces.id, projects.repositoryWorkspaceId))
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) {
    return err({ type: 'project-not-found', message: `Project ${projectId} was not found` });
  }

  // Tombstone first: admission checks (task/automation creation and deletion
  // preconditions) read `deletedAt`, so the cascade below runs against a project
  // already marked as deleting. Nothing below looks the project up by id again (those
  // lookups skip tombstoned rows); the host comes from the row read above. An
  // already-tombstoned project resumes the cascade. Zero rows updated: a concurrent delete.
  if (project.deletedAt === null) {
    const tombstoned = db.transaction(
      (tx) =>
        tx
          .update(projects)
          .set({ deletedAt: new Date(createdAt).toISOString() })
          .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
          .run().changes
    );
    if (tombstoned === 0) {
      return err({ type: 'project-deleting', message: 'Project is already being deleted.' });
    }
  }
  appDbPokes.projects.poke({ projectId });
  await dependencies.projects.invalidate(projectId, 'deletion').catch((error: unknown) => {
    dependencies.logger.warn('deleteProject: failed to dispose project attachment', {
      projectId,
      error: String(error),
    });
  });

  const taskRows = await db.select().from(tasks).where(eq(tasks.projectId, projectId));
  const registryRows = await loadProjectRegistryRows(db, project);
  const registryRowById = new Map(registryRows.map((row) => [row.id, row]));
  const repository = {
    location: project.repositoryLocation,
    sshConnectionId: project.repositorySshConnectionId,
  };

  // Kill each task's sessions best-effort before its worktree goes away.
  for (const task of taskRows) {
    const workspace = task.workspaceId ? registryRowById.get(task.workspaceId) : undefined;
    const host = operationHostRef({ workspace, repository });
    await killTaskSessions(dependencies, task, host, workspace?.path ?? undefined);
  }

  // Host-artifact cascade: reachable provenance worktrees remove through the verb,
  // unreachable ones tombstone for the sweep, everything else untracks. This runs while
  // the task rows still exist, because they are how a retry finds the worktrees.
  for (const row of registryRows) {
    await removeProjectWorkspace(db, dependencies.runtimes, {
      workspace: row,
      host: operationHostRef({ workspace: row, repository }),
      createdAt,
    });
  }
  appDbPokes.workspaces.poke({ projectId });

  // Conversation mirror rows keep their project link and die with the project row's
  // FK cascade — same as before; the host records survive and resync as adopted.
  for (const task of taskRows) {
    db.transaction((tx) => {
      tx.delete(tasks).where(eq(tasks.id, task.id)).run();
    });
    dependencies.telemetry.capture('task_deleted', { project_id: projectId, task_id: task.id });
  }
  appDbPokes.tasks.poke({ projectId });

  await purgeProjectLocalState(dependencies, projectId, operationHostRef({ repository }));
  appDbPokes.projects.poke({ projectId });
  return ok(undefined);
}

/** Tracked registry rows referenced by the project: task workspaces + the repository row. */
async function loadProjectRegistryRows(
  db: AppDb,
  project: { id: string; repositoryWorkspaceId: string | null }
): Promise<WorkspaceRow[]> {
  const taskRows = await db
    .select({ workspaceId: tasks.workspaceId })
    .from(tasks)
    .where(eq(tasks.projectId, project.id));
  const candidateIds = new Set(
    taskRows.map((row) => row.workspaceId).filter((id): id is string => id !== null)
  );
  if (project.repositoryWorkspaceId) candidateIds.add(project.repositoryWorkspaceId);
  if (candidateIds.size === 0) return [];
  return db
    .select()
    .from(workspaces)
    .where(and(inArray(workspaces.id, [...candidateIds]), liveWorkspaces()));
}

async function purgeProjectLocalState(
  dependencies: ProjectDeletionDependencies,
  projectId: string,
  host: HostRef
): Promise<void> {
  const { db } = dependencies;
  await dependencies.pullRequests.deleteProjectData(projectId);
  // The automations are detached, not deleted (the delete dialog says so): their
  // deployments leave the project's host here, and the row delete below sets their
  // `project_id` to NULL through the foreign key.
  await dependencies.automations.removeProjectDeployments(projectId, host);
  const client = await dependencies.getMementosRuntimeClient();
  const taskRows = await db.select({ id: tasks.id }).from(tasks);
  const [projectResult, taskResult] = await Promise.all([
    client.deleteBySubject(projectSubject({ projectId })),
    client.deleteOrphans({ kind: taskSubject.kind, validKeys: taskRows.map(({ id }) => id) }),
  ]);
  if (!projectResult.success) throw new Error(projectResult.error.message);
  if (!taskResult.success) throw new Error(taskResult.error.message);
  // Last: once the row is gone there is nothing left to resume from.
  await db.delete(projects).where(eq(projects.id, projectId));
  projectEvents._emit('project:deleted', projectId);
  dependencies.telemetry.capture('project_deleted', { project_id: projectId });
}

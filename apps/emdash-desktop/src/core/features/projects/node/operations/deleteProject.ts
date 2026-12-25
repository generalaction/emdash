import type { HostRef } from '@emdash/core/primitives/host/api';
import { err, ok, type Result } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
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
import { storedWorkspacePathIdentityKey } from '@core/features/workspaces/api/workspace-path-identity';
import type { TelemetryService } from '@core/primitives/telemetry/api/telemetry';
import type { MutationError } from '@core/primitives/wire/api/mutations';
import type { AppDb } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { automations, projects, tasks, type WorkspaceRow } from '@core/services/app-db/node/schema';
import type { HostAvailability } from '@core/services/hosts/api/availability';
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
  hosts: Pick<HostAvailability, 'lease' | 'requireReady'>;
  logger: Logger;
  projects: Pick<ProjectAttachmentManager, 'invalidate'>;
  pullRequests: { deleteProjectData(projectId: string): Promise<void> };
  sessionCleanup: TaskSessionCleanup;
  telemetry: Pick<TelemetryService, 'capture'>;
};

/** Project ids with a deletion running in this process; a second call is refused. */
const deletionsInFlight = new Set<string>();

/**
 * Deletes a project. An explicit request for a project already tombstoned (an earlier
 * attempt failed; the renderer restores the project in its list then) finishes it: every
 * step after the tombstone is safe to run again, and the tombstoned row stays until the
 * last step, so a retry finds it. Nothing calls this unattended: `deleted_at` is also
 * set by other code (registry backfill retires duplicate projects with it).
 */
export async function deleteProject(
  dependencies: ProjectDeletionDependencies,
  projectId: string
): Promise<ProjectDeletionResult> {
  if (deletionsInFlight.has(projectId)) {
    return err({ type: 'project-deleting', message: 'Project is already being deleted.' });
  }
  deletionsInFlight.add(projectId);
  const scope = createScope({ label: `delete-project:${projectId}` });
  try {
    return await runProjectDeletion(dependencies, projectId, scope);
  } finally {
    deletionsInFlight.delete(projectId);
    await scope.dispose();
  }
}

async function runProjectDeletion(
  dependencies: ProjectDeletionDependencies,
  projectId: string,
  scope: Scope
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
  const repository = {
    location: project.repositoryLocation,
    sshConnectionId: project.repositorySshConnectionId,
  };
  // The attachment may hold the last lease on the host, and the steps below still need the
  // connection. An offline host is not leased: deletion must not start connecting to it.
  const projectHost = operationHostRef({ repository });
  if (dependencies.hosts.requireReady(projectHost).success) {
    dependencies.hosts.lease(projectHost, scope);
  }
  await dependencies.projects.invalidate(projectId, 'deletion').catch((error: unknown) => {
    dependencies.logger.warn('deleteProject: failed to dispose project attachment', {
      projectId,
      error: String(error),
    });
  });

  const taskRows = await db.select().from(tasks).where(eq(tasks.projectId, projectId));
  const registryRows = await loadProjectRegistryRows(db, project);
  const registryRowById = new Map(registryRows.map((row) => [row.id, row]));

  // Kill each task's sessions best-effort before its worktree goes away.
  for (const task of taskRows) {
    const workspace = task.workspaceId ? registryRowById.get(task.workspaceId) : undefined;
    const host = operationHostRef({ workspace, repository });
    await killTaskSessions(dependencies, task, host, workspace?.path ?? undefined);
  }

  // Host-artifact cascade: reachable provenance worktrees remove through the verb,
  // unreachable ones tombstone for the sweep, everything else untracks. This runs while
  // the task rows still exist, because they are how a retry finds the worktrees.
  // Ownership is checked again right before each removal: the project is hidden by now, so
  // the user may add the folder again and claim or reuse these rows meanwhile.
  for (const row of registryRows) {
    const keep = async () => (await loadForeignOwnership(db, projectId))(row);
    if (await keep()) continue;
    await removeProjectWorkspace(db, dependencies.runtimes, {
      workspace: row,
      host: operationHostRef({ workspace: row, repository }),
      createdAt,
      keep,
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

  await purgeProjectLocalState(dependencies, projectId, projectHost);
  appDbPokes.projects.poke({ projectId });
  return ok(undefined);
}

/**
 * Tracked registry rows referenced by the project: task workspaces + the repository row.
 * All of them give session cleanup its paths; which ones may be removed is decided per row
 * by `loadForeignOwnership` in the removal loop. Rows can be shared: a project re-added on
 * a folder after an interrupted delete, or a duplicate project that the registry backfill
 * retired by tombstoning it onto the survivor's workspace.
 */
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

/**
 * What other live projects own: their repository rows, the workspaces of their live tasks
 * and of their live automations, and every row for the same directory as one of those
 * (the registry's own path identity). Returns "is this row owned elsewhere".
 */
async function loadForeignOwnership(
  db: AppDb,
  projectId: string
): Promise<(row: WorkspaceRow) => boolean> {
  const otherLive = and(ne(projects.id, projectId), isNull(projects.deletedAt));
  const otherProjects = await db
    .select({ id: projects.repositoryWorkspaceId })
    .from(projects)
    .where(otherLive);
  const otherTasks = await db
    .select({ id: tasks.workspaceId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(otherLive, isNull(tasks.deletedAt)));
  const otherAutomations = await db
    .select({ config: automations.taskConfig })
    .from(automations)
    .innerJoin(projects, eq(projects.id, automations.projectId))
    .where(and(otherLive, isNull(automations.deletedAt)));
  const ids = new Set<string>();
  for (const { id } of [...otherProjects, ...otherTasks]) if (id) ids.add(id);
  for (const { config } of otherAutomations) {
    const target = config?.workspaceConfig.workspace;
    if (target?.kind === 'repository-instance') ids.add(target.workspaceId);
  }
  const owned = ids.size
    ? await db
        .select()
        .from(workspaces)
        .where(inArray(workspaces.id, [...ids]))
    : [];
  const paths = new Set(owned.flatMap((row) => pathIdentity(row) ?? []));
  return (row) => ids.has(row.id) || paths.has(pathIdentity(row) ?? '');
}

function pathIdentity(row: WorkspaceRow): string | undefined {
  if (!row.location || !row.path) return undefined;
  return storedWorkspacePathIdentityKey(row.location, row.sshConnectionId, row.path);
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

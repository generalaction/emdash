import { inArray } from 'drizzle-orm';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import { automations, projects, tasks } from '@core/services/app-db/node/schema';

export type WorkspaceAnnotationIndex = {
  taskWorkspaceIds: Set<string>;
  projectRepositoryWorkspaceIds: Set<string>;
};

/** The desktop-owned annotation links for a set of mirror rows (task + project-repo). */
export function loadWorkspaceAnnotations(
  db: AppDb | DrizzleTx,
  workspaceIds: string[]
): WorkspaceAnnotationIndex {
  if (workspaceIds.length === 0) {
    return {
      taskWorkspaceIds: new Set<string>(),
      projectRepositoryWorkspaceIds: new Set<string>(),
    };
  }
  const taskRows = db
    .select({ workspaceId: tasks.workspaceId })
    .from(tasks)
    .where(inArray(tasks.workspaceId, workspaceIds))
    .all();
  const projectRows = db
    .select({ workspaceId: projects.repositoryWorkspaceId })
    .from(projects)
    .where(inArray(projects.repositoryWorkspaceId, workspaceIds))
    .all();
  return {
    taskWorkspaceIds: new Set(
      taskRows.flatMap((row) => (row.workspaceId ? [row.workspaceId] : []))
    ),
    projectRepositoryWorkspaceIds: new Set(
      projectRows.flatMap((row) => (row.workspaceId ? [row.workspaceId] : []))
    ),
  };
}

/**
 * The ids in `workspaceIds` that an automation runs in (a `repository-instance` task
 * workspace), soft-deleted automations included. The reference lives in the task config
 * JSON, so every automation row is read; the table is small.
 */
export function loadAutomationWorkspaceIds(
  db: AppDb | DrizzleTx,
  workspaceIds: readonly string[]
): Set<string> {
  const referenced = new Set<string>();
  if (workspaceIds.length === 0) return referenced;
  const candidates = new Set(workspaceIds);
  const rows = db.select({ config: automations.taskConfig }).from(automations).all();
  for (const { config } of rows) {
    const target = config?.workspaceConfig.workspace;
    if (target?.kind === 'repository-instance' && candidates.has(target.workspaceId)) {
      referenced.add(target.workspaceId);
    }
  }
  return referenced;
}

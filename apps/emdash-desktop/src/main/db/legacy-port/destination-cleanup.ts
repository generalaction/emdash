import type Database from 'better-sqlite3';
import { tableExists } from './sqlite-utils';

function runDelete(sqlite: Database.Database, tableName: string, sql: string, ids: string[]): void {
  if (!tableExists(sqlite, tableName)) return;
  sqlite.prepare(sql).run(...ids);
}

/**
 * Workspace rows that belong to the given projects: each project's repository row, the
 * worktrees under it, and the rows its tasks are bound to.
 */
function workspaceIdsOwnedByProjects(
  sqlite: Database.Database,
  ids: string[],
  placeholders: string
): string[] {
  if (!tableExists(sqlite, 'workspaces')) return [];

  const repositories = `SELECT repository_workspace_id FROM projects
    WHERE id IN (${placeholders}) AND repository_workspace_id IS NOT NULL`;
  const boundToTasks = tableExists(sqlite, 'tasks')
    ? `UNION SELECT workspace_id FROM tasks
        WHERE project_id IN (${placeholders}) AND workspace_id IS NOT NULL`
    : '';
  const rows = sqlite
    .prepare(
      `${repositories}
      UNION SELECT id FROM workspaces WHERE parent_id IN (${repositories})
      ${boundToTasks}`
    )
    .pluck()
    .all(...ids, ...ids, ...(boundToTasks ? ids : [])) as string[];
  return rows;
}

/** Removes the given workspace rows unless a remaining project or task still uses them. */
function deleteUnreferencedWorkspaces(sqlite: Database.Database, workspaceIds: string[]): void {
  if (workspaceIds.length === 0) return;

  const placeholders = workspaceIds.map(() => '?').join(', ');
  const stillBoundToTask = tableExists(sqlite, 'tasks')
    ? `AND id NOT IN (SELECT workspace_id FROM tasks WHERE workspace_id IS NOT NULL)`
    : '';
  sqlite
    .prepare(
      `DELETE FROM workspaces
      WHERE id IN (${placeholders})
        AND id NOT IN (
          SELECT repository_workspace_id FROM projects WHERE repository_workspace_id IS NOT NULL
        )
        ${stillBoundToTask}`
    )
    .run(...workspaceIds);
}

export function deleteProjectsById(
  sqlite: Database.Database,
  projectIds: ReadonlySet<string>
): void {
  if (projectIds.size === 0) return;
  if (!tableExists(sqlite, 'projects')) return;

  const ids = [...projectIds];
  const placeholders = ids.map(() => '?').join(', ');
  const ownedWorkspaceIds = workspaceIdsOwnedByProjects(sqlite, ids, placeholders);

  if (tableExists(sqlite, 'conversations')) {
    runDelete(
      sqlite,
      'messages',
      `DELETE FROM messages WHERE conversation_id IN (
        SELECT id FROM conversations WHERE project_id IN (${placeholders})
      )`,
      ids
    );
  }

  runDelete(
    sqlite,
    'terminals',
    `DELETE FROM terminals WHERE project_id IN (${placeholders})`,
    ids
  );
  runDelete(
    sqlite,
    'conversations',
    `DELETE FROM conversations WHERE project_id IN (${placeholders})`,
    ids
  );
  runDelete(
    sqlite,
    'editor_buffers',
    `DELETE FROM editor_buffers WHERE project_id IN (${placeholders})`,
    ids
  );
  runDelete(
    sqlite,
    'project_remotes',
    `DELETE FROM project_remotes WHERE project_id IN (${placeholders})`,
    ids
  );
  runDelete(sqlite, 'tasks', `DELETE FROM tasks WHERE project_id IN (${placeholders})`, ids);
  sqlite.prepare(`DELETE FROM projects WHERE id IN (${placeholders})`).run(...ids);
  deleteUnreferencedWorkspaces(sqlite, ownedWorkspaceIds);
}

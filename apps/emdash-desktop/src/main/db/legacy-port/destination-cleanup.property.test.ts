/**
 * Property test: deleteProjectsById replaces SQLite's foreign-key actions (real SQLite, `main-db`).
 *
 * Law: for every set of projects with settings, remotes, tasks, workspaces, conversations,
 * terminals and automations, linked within or across projects or to no project, and every subset
 * of those projects, deleting the subset with foreign keys disabled
 * - leaves no foreign-key violation;
 * - leaves each table exactly as `DELETE FROM projects` does with foreign keys enabled;
 * - removes the workspaces the deleted projects and their tasks used, except those that a
 *   remaining project or task uses (these links have no foreign key for SQLite to act on).
 *
 * Guards: project settings, automations, and conversations and terminals of other projects that
 * were left pointing at deleted projects and tasks.
 */
import Database from 'better-sqlite3';
import fc from 'fast-check';
import { beforeAll, expect, it } from 'vitest';
import { initializeDatabase } from '@main/db/initialize';
import { deleteProjectsById } from './destination-cleanup';
import { listUserTables } from './reset';
import { quoteIdentifier, withForeignKeysDisabled } from './sqlite-utils';

// Slow property: the time limit follows agents/workflows/testing.md.
const timeoutMs = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

// Links are positions, taken modulo the number of rows they can point to.
const link = fc.nat({ max: 11 });
const optionalLink = fc.option(link, { nil: null });

const scenario = fc.record({
  projects: fc.array(
    fc.record({
      deleted: fc.boolean(),
      settings: fc.boolean(),
      remotes: fc.uniqueArray(fc.constantFrom('origin', 'upstream'), { maxLength: 2 }),
      worktrees: fc.nat({ max: 2 }),
    }),
    { minLength: 1, maxLength: 5 }
  ),
  tasks: fc.array(fc.record({ project: link, workspace: optionalLink }), { maxLength: 6 }),
  conversations: fc.array(fc.record({ project: optionalLink, task: optionalLink }), {
    maxLength: 8,
  }),
  terminals: fc.array(fc.record({ project: link, task: link }), { maxLength: 6 }),
  automations: fc.array(fc.record({ project: optionalLink }), { maxLength: 4 }),
});
type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never;

// Each run opens its own copy of one migrated, empty database.
let emptyDatabase: Buffer;
beforeAll(async () => {
  const migrated = await initializeDatabase(new Database(':memory:'));
  emptyDatabase = migrated.serialize();
  migrated.close();
});

function pick(ids: string[], position: number | null): string | null {
  return position === null || ids.length === 0 ? null : ids[position % ids.length];
}

/** Inserts the scenario with foreign keys enabled, so every generated link is valid. */
function seed(sqlite: Database.Database, input: Scenario): void {
  const insert = (table: string, row: Record<string, string | number | null>) => {
    const columns = Object.keys(row);
    sqlite
      .prepare(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
      )
      .run(...Object.values(row));
  };
  const projectIds = input.projects.map((_, index) => `project-${index}`);
  const workspaceIds: string[] = [];
  const taskIds: string[] = [];

  input.projects.forEach((project, index) => {
    const id = projectIds[index];
    const repository = `repository-${index}`;
    insert('workspaces', { id: repository, type: 'local', kind: 'repository' });
    workspaceIds.push(repository);
    for (let worktree = 0; worktree < project.worktrees; worktree += 1) {
      const worktreeId = `worktree-${index}-${worktree}`;
      insert('workspaces', {
        id: worktreeId,
        type: 'local',
        kind: 'worktree',
        parent_id: repository,
      });
      workspaceIds.push(worktreeId);
    }
    insert('projects', { id, name: id, repository_workspace_id: repository });
    if (project.settings) insert('project_settings', { project_id: id });
    for (const remote of project.remotes) {
      insert('project_remotes', { project_id: id, remote_name: remote, remote_url: remote });
    }
  });
  input.tasks.forEach((task, index) => {
    const id = `task-${index}`;
    insert('tasks', {
      id,
      project_id: pick(projectIds, task.project),
      name: id,
      status: 'todo',
      workspace_id: pick(workspaceIds, task.workspace),
    });
    taskIds.push(id);
  });
  input.conversations.forEach((conversation, index) =>
    insert('conversations', {
      id: `conversation-${index}`,
      project_id: pick(projectIds, conversation.project),
      task_id: pick(taskIds, conversation.task),
      title: 'Conversation',
    })
  );
  // A terminal always has a task.
  if (taskIds.length > 0) {
    input.terminals.forEach((terminal, index) =>
      insert('terminals', {
        id: `terminal-${index}`,
        project_id: pick(projectIds, terminal.project),
        task_id: pick(taskIds, terminal.task),
        name: 'Terminal',
      })
    );
  }
  input.automations.forEach((automation, index) =>
    insert('automations', {
      id: `automation-${index}`,
      name: 'Automation',
      project_id: pick(projectIds, automation.project),
      created_at: 1,
      updated_at: 1,
    })
  );
}

type Tables = Record<string, unknown[]>;

function readTables(sqlite: Database.Database): Tables {
  return Object.fromEntries(
    listUserTables(sqlite).map((table) => [
      table,
      sqlite.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).all(),
    ])
  );
}

/** What `action` leaves behind; the seeded rows are restored for the next caller. */
function outcomeOf(
  sqlite: Database.Database,
  action: () => void
): { tables: Tables; violations: unknown } {
  sqlite.exec('BEGIN');
  try {
    action();
    return { tables: readTables(sqlite), violations: sqlite.pragma('foreign_key_check') };
  } finally {
    sqlite.exec('ROLLBACK');
  }
}

function expectedWorkspaces(before: Tables, deleted: ReadonlySet<string>): unknown[] {
  const projects = before.projects as Array<{ id: string; repository_workspace_id: string }>;
  const tasks = before.tasks as Array<{ project_id: string; workspace_id: string | null }>;
  const workspaces = before.workspaces as Array<{ id: string; parent_id: string | null }>;
  const used = (byDeleted: boolean) =>
    new Set([
      ...projects
        .filter((project) => deleted.has(project.id) === byDeleted)
        .map((project) => project.repository_workspace_id),
      ...tasks
        .filter((task) => deleted.has(task.project_id) === byDeleted)
        .map((task) => task.workspace_id),
    ]);
  const deletedRepositories = new Set(
    projects.filter(({ id }) => deleted.has(id)).map((project) => project.repository_workspace_id)
  );
  const usedByDeleted = used(true);
  const usedByRemaining = used(false);
  return workspaces.filter(
    ({ id, parent_id }) =>
      usedByRemaining.has(id) ||
      !(usedByDeleted.has(id) || (parent_id !== null && deletedRepositories.has(parent_id)))
  );
}

it(
  'deletes projects as SQLite does with foreign keys enabled',
  () => {
    fc.assert(
      fc.property(scenario, (input) => {
        const sqlite = new Database(emptyDatabase);
        try {
          sqlite.pragma('foreign_keys = ON');
          seed(sqlite, input);
          const deleted = new Set(
            input.projects.flatMap((project, index) =>
              project.deleted ? [`project-${index}`] : []
            )
          );
          const before = readTables(sqlite);

          const cascaded = outcomeOf(sqlite, () => {
            for (const id of deleted) sqlite.prepare('DELETE FROM projects WHERE id = ?').run(id);
          });
          const actual = withForeignKeysDisabled(sqlite, () =>
            outcomeOf(sqlite, () => deleteProjectsById(sqlite, deleted))
          );

          expect(actual.violations).toEqual([]);
          expect(actual.tables).toEqual({
            ...cascaded.tables,
            workspaces: expectedWorkspaces(before, deleted),
          });
        } finally {
          sqlite.close();
        }
      }),
      { interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
    );
  },
  timeoutMs
);

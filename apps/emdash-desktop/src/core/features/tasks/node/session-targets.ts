import { eq } from 'drizzle-orm';
import { conversationRegistryTable as conversations } from '@core/features/conversations/api/node/registry';
import type { AppDb } from '@core/services/app-db/node/db';
import { terminals } from '@core/services/app-db/node/schema';

export type TaskSessionLeaves = {
  /** The task's conversations of every type; `tui` marks the ones that are not ACP sessions. */
  conversations: { id: string; projectId: string; tui: boolean }[];
  terminals: { id: string; projectId: string }[];
};

/**
 * The conversations and terminals of a task, each with the project it was created in: a session
 * is identified by `<project>:<task>:<leaf>`, so the project is read from the row, not assumed.
 */
export async function getTaskSessionLeaves(db: AppDb, taskId: string): Promise<TaskSessionLeaves> {
  const [conversationRows, terminalRows] = await Promise.all([
    db
      .select({
        id: conversations.id,
        projectId: conversations.projectId,
        type: conversations.type,
      })
      .from(conversations)
      .where(eq(conversations.taskId, taskId)),
    db
      .select({ id: terminals.id, projectId: terminals.projectId })
      .from(terminals)
      .where(eq(terminals.taskId, taskId)),
  ]);

  return {
    conversations: conversationRows.flatMap((row) =>
      row.projectId === null
        ? []
        : [{ id: row.id, projectId: row.projectId, tui: row.type !== 'acp' }]
    ),
    terminals: terminalRows.map((row) => ({ id: row.id, projectId: row.projectId })),
  };
}

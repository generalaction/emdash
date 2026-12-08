import { and, eq, isNull } from 'drizzle-orm';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { mapConversationRowToConversation } from '@core/features/conversations/api/node/utils';
import type { AppDb } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { tasks } from '@core/services/app-db/node/schema';
import { conversationWireEvents } from './event-host';

/**
 * The machine page's "link into a task" affordance (spec §8): task links are client
 * registry annotations, so linking never touches the host record — it only rewrites
 * the row's `projectId`/`taskId` annotation columns.
 */
export async function linkConversationToTask(
  db: AppDb,
  input: { conversationId: string; projectId: string; taskId: string }
): Promise<void> {
  const registry = createConversationRegistry(db);
  const row = registry.getLive(input.conversationId);
  if (!row) {
    throw new Error(`Conversation ${input.conversationId} was not found`);
  }

  const [task] = db
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId), isNull(tasks.deletedAt))
    )
    .limit(1)
    .all();
  if (!task) {
    throw new Error(`Task ${input.taskId} was not found in project ${input.projectId}`);
  }

  const { projectId, taskId } = input;
  if (row.projectId === projectId && row.taskId === taskId) return;

  const owner = { projectId, taskId };
  const conversation = mapConversationRowToConversation({ ...row, ...owner });
  if (!conversation || registry.annotate(row.id, owner) !== 1) {
    throw new Error(`Could not link conversation ${row.id} to task ${taskId}`);
  }

  // Only task membership changed; the host conversation was neither destroyed nor started.
  if (row.projectId !== null && row.taskId !== null) {
    conversationWireEvents.emit(undefined, {
      type: 'deleted',
      conversationId: row.id,
      projectId: row.projectId,
      taskId: row.taskId,
    });
  }
  conversationWireEvents.emit(undefined, { type: 'created', conversation });
  appDbPokes.conversations.poke(owner);
  if (row.projectId && row.projectId !== input.projectId) {
    appDbPokes.conversations.poke({
      projectId: row.projectId,
      taskId: row.taskId ?? undefined,
    });
  }
}

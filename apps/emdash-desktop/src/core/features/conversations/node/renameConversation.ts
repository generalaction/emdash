import { hostRefEquals, type HostRef } from '@emdash/core/primitives/host/api';
import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { MAX_CONVERSATION_TITLE_LENGTH } from '@core/primitives/conversations/api';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { conversationWireEvents } from './event-host';
import type { HostConversationMutationDeps } from './host-mutation';
import { resolveConversationHostClient } from './host-mutation';

// Only the ACP bridge supplies an origin. Explicit edits come through the desktop controller.
export async function renameConversation(
  deps: HostConversationMutationDeps,
  conversationId: string,
  name: string,
  provider?: { host: HostRef; signal: AbortSignal }
) {
  const title = name.trim().slice(0, MAX_CONVERSATION_TITLE_LENGTH);
  const { row, client, host } = await resolveConversationHostClient(deps, conversationId);

  const acp = row.type === 'acp';
  if (provider && (!acp || provider.signal.aborted || !hostRefEquals(provider.host, host))) return;
  const renamed = await client.rename(
    acp
      ? { conversationId, title, source: provider ? 'provider' : 'manual' }
      : { conversationId, title }
  );
  if (!renamed.success) {
    throw new Error(`Rename was rejected by the host: ${renamed.error.message}`);
  }

  // A reply can trail a newer write or another desktop's observation. Only the ordered
  // records mirror projects ACP titles. PTY keeps its existing foreground update.
  if (acp) return;

  const now = new Date().toISOString();
  createConversationRegistry(deps.db).refresh(conversationId, {
    title: renamed.data.title,
    updatedAt: new Date(renamed.data.updatedAt).toISOString(),
    lastObservedAt: now,
  });

  if (row.projectId !== null && row.taskId !== null) {
    publishConversationRename(conversationId, row.projectId, row.taskId, renamed.data.title);
  }
  appDbPokes.conversations.poke({
    projectId: row.projectId ?? undefined,
    taskId: row.taskId ?? undefined,
  });
}

export function publishConversationRename(
  conversationId: string,
  projectId: string,
  taskId: string,
  title: string
): void {
  conversationEvents._emit('conversation:renamed', conversationId, projectId, taskId, title);
  conversationWireEvents.emit(undefined, {
    type: 'changed',
    conversationId,
    taskId,
    projectId,
    changes: { title },
  });
}

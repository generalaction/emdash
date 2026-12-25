import type { HostRef } from '@emdash/core/primitives/host/api';
import { and, eq, inArray } from 'drizzle-orm';
import {
  conversationRegistryTable as conversations,
  liveConversations,
} from '@core/features/conversations/api/node/registry';
import type { AppDb } from '@core/services/app-db/node/db';
import { hostIdentityFilter } from '@core/services/reconcile-sweep/node/host-identity-filter';

export async function loadActiveAgentStatusConversationIds(
  db: AppDb,
  host: HostRef,
  conversationType: 'acp' | 'pty'
): Promise<string[]> {
  const rows = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        liveConversations(),
        hostIdentityFilter(host, conversations),
        eq(conversations.type, conversationType),
        inArray(conversations.agentStatus, ['working', 'awaiting-input'])
      )
    );
  return rows.map((row) => row.id);
}

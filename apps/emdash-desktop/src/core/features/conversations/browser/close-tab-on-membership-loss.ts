import { reaction } from 'mobx';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import type { TabHandle } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';

export function closeTabOnMembershipLoss(
  taskId: string,
  conversationId: string,
  handle: TabHandle
) {
  return reaction(
    () => conversationRegistry.get(taskId)?.conversations.has(conversationId) ?? false,
    (exists) => {
      if (!exists) void handle.close();
    }
  );
}

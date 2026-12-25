import { reaction } from 'mobx';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import type { TabHandle } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';

export type MissingConversationTab = { store: null; dispose(): void };

/** Reopen and restore bypass onBeforeOpen. Do not acquire or bootstrap a known non-member. */
export function closeIfMissingConversation(
  taskId: string,
  conversationId: string,
  handle: TabHandle
): MissingConversationTab | undefined {
  const manager = conversationRegistry.get(taskId);
  if (!manager || manager.conversations.has(conversationId) || manager.list.data === null) return;
  // initialize() runs before the pane inserts the entry. Cancel if replaced before insertion settles.
  const timer = setTimeout(() => void handle.close({ recordHistory: false }), 0);
  return { store: null, dispose: () => clearTimeout(timer) };
}

export function closeTabOnMembershipLoss(
  taskId: string,
  conversationId: string,
  handle: TabHandle
) {
  const manager = conversationRegistry.get(taskId);
  // Only a cold restore needs to observe the demand-loaded snapshot. A normal
  // membership change is authoritative on its own and shouldn't start a refetch.
  const cold = manager && !manager.conversations.has(conversationId) && manager.list.data === null;
  return reaction(
    () => {
      if (manager?.conversations.has(conversationId)) return true;
      return cold && manager.list.data === null ? undefined : false;
    },
    (exists, previously) => {
      if (exists === false || (previously === true && !exists)) {
        void handle.close({ recordHistory: false });
      }
    }
  );
}

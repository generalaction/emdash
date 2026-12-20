import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import type {
  TabHandle,
  TabResource,
} from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { closeTabOnMembershipLoss } from '../close-tab-on-membership-loss';
import { renameConversationWithFeedback } from '../rename-conversation';
import type { AcpChatStore } from './acp-chat-store';
import { closeSubagentTabs } from './acp-subagent-tabs';

/**
 * Domain resource for a single open ACP-chat tab.
 *
 * Thin wrapper over AcpChatStore that implements TabResource.
 * The store's lifecycle is managed by AcpChatResourceManager (retain/release).
 * This resource simply exposes the store and bootstraps it on activate.
 */
export class AcpChatTabResource implements TabResource {
  private readonly stopWatchingMembership: () => void;

  constructor(
    readonly store: AcpChatStore,
    handle: TabHandle
  ) {
    this.stopWatchingMembership = closeTabOnMembershipLoss(
      store.taskId,
      store.conversationId,
      handle
    );
  }

  dispose(): void {
    this.stopWatchingMembership();
  }

  onClose(context?: { keptTabId?: string }): void {
    // Subagents are part of their conversation: closing it closes their tabs too, except one
    // that a "close others" keeps.
    closeSubagentTabs(
      this.store.projectId,
      this.store.taskId,
      this.store.conversationId,
      context?.keptTabId
    );
    const conversation = conversationRegistry
      .get(this.store.taskId)
      ?.conversations.get(this.store.conversationId);
    if (conversation && !conversation.seen) conversation.markSeen();
  }

  onActivate(): void {
    // Lazy bootstrap: safe to call repeatedly (idempotent).
    this.store.bootstrap();
    // Mirror ConversationTabResource: clear the notification indicator when
    // the user opens this tab.
    const conversation = conversationRegistry
      .get(this.store.taskId)
      ?.conversations.get(this.store.conversationId);
    if (conversation && !conversation.seen) conversation.markSeen();
  }

  rename(name: string): void {
    renameConversationWithFeedback(
      conversationRegistry.get(this.store.taskId),
      this.store.conversationId,
      name
    );
  }
}

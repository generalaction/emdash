import { toast } from '@emdash/ui/react/primitives';
import type { ConversationManagerStore } from '@core/features/conversations/api/browser/conversation-manager';

/**
 * Renames a conversation from a UI action. The store shows the new title at once and restores
 * the old one if the rename fails, so tell the user why the title reverted.
 */
export function renameConversationWithFeedback(
  conversations: ConversationManagerStore | undefined,
  conversationId: string,
  name: string
): void {
  void conversations?.renameConversation(conversationId, name).catch((error: unknown) => {
    toast.error('Failed to rename conversation', {
      description: error instanceof Error ? error.message : String(error),
    });
  });
}

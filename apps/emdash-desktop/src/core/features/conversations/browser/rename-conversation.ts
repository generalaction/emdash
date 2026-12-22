import { toast } from '@emdash/ui/react/primitives';
import type { ConversationManagerStore } from '@core/features/conversations/api/browser/conversation-manager';

/**
 * Renames a conversation from a UI action. PTY conversations update optimistically and roll back
 * on failure, while ACP conversations receive host-ordered title updates. Tell the user when the
 * host rejects either rename.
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

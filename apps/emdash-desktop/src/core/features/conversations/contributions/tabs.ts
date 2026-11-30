import { acpChatTabProvider } from '../browser/acp/acp-chat-tab-provider';
import { acpSubagentTabProvider } from '../browser/acp/acp-subagent-tab-provider';
import { conversationTabProvider } from '../browser/conversation-tab-provider';

export const conversationTaskTabContributions = [
  conversationTabProvider,
  acpChatTabProvider,
  acpSubagentTabProvider,
] as const;

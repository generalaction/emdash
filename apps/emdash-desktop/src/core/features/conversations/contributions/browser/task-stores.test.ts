import { expect, it, vi } from 'vitest';
import { getAcpChatResourceManager } from '@core/features/conversations/browser/acp/acp-chat-resource-manager';
import { getConversationSessionManager } from '@core/features/conversations/browser/stores/conversation-session-manager';
import { conversationTaskStoreContributions } from './task-stores';

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectHostAccess: () => undefined,
}));
vi.mock('@core/features/editor/api/browser/open-file-in-file-editor', () => ({
  makeFileLinkHandlers: () => ({}),
}));
vi.mock('@core/features/terminals/api/browser/pty/pty', () => ({ FrontendPty: class {} }));
vi.mock('@core/features/conversations/browser/acp/acp-chat-store', () => ({
  AcpChatStore: class {
    dispose = vi.fn();
  },
}));

function disposeTaskStores(taskId: string): void {
  for (const contribution of conversationTaskStoreContributions) {
    contribution.dispose?.(undefined as never, { taskId } as never);
  }
}

it('releases the session manager when the task store is disposed', () => {
  const manager = getConversationSessionManager('t');
  disposeTaskStores('t');
  expect(getConversationSessionManager('t')).not.toBe(manager);
  disposeTaskStores('t');
});

it('task teardown releases the ACP resource manager and the chats it holds', () => {
  const manager = getAcpChatResourceManager('t', 'p');
  const other = getAcpChatResourceManager('other', 'p');
  const chat = manager.acquire('c');
  disposeTaskStores('t');
  expect(chat.dispose).toHaveBeenCalledOnce();
  expect(getAcpChatResourceManager('t', 'p')).not.toBe(manager);
  expect(getAcpChatResourceManager('other', 'p')).toBe(other);
  disposeTaskStores('t');
  disposeTaskStores('other');
});

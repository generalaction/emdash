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

it('keeps a closed chat for a quick reopen of its task, then releases the ACP manager', () => {
  vi.useFakeTimers();
  try {
    const manager = getAcpChatResourceManager('t', 'p');
    const chat = manager.acquire('c');
    manager.release('c');
    disposeTaskStores('t');

    // Reopened within the grace period: an unsaved edit to a queued message is still there.
    expect(getAcpChatResourceManager('t', 'p').acquire('c')).toBe(chat);
    expect(chat.dispose).not.toHaveBeenCalled();

    getAcpChatResourceManager('t', 'p').release('c');
    disposeTaskStores('t');
    vi.advanceTimersByTime(5_000);
    expect(chat.dispose).toHaveBeenCalledOnce();
    expect(getAcpChatResourceManager('t', 'p')).not.toBe(manager);
  } finally {
    vi.useRealTimers();
  }
});

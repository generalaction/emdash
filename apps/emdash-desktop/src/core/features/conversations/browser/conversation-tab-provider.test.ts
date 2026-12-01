import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneStore } from '@core/primitives/workbench-shell/browser/tabs/pane-store';
import { conversationTabProvider } from './conversation-tab-provider';
import { releaseConversationSessionManager } from './stores/conversation-session-manager';

const conversations = vi.hoisted(() => ({
  conversations: new Map<string, unknown>(),
  hostAccess: undefined,
  hydrateConversation: vi.fn(async (_id: string) => {}),
  dehydrateConversation: vi.fn(async (_id: string) => {}),
}));
vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: { get: () => conversations },
}));
vi.mock('./conversations-panel', () => ({ ConversationsPanel: () => null }));
vi.mock('./conversation-tab-item', () => ({
  ConversationTabBarItem: () => null,
  ConversationTabBarItemDragPreview: () => null,
}));

afterEach(() => {
  releaseConversationSessionManager('task-1');
  conversations.conversations.clear();
  conversations.hydrateConversation.mockClear();
  conversations.dehydrateConversation.mockClear();
  vi.useRealTimers();
});

function newPane() {
  const context = { viewId: 'task-1', projectId: 'project-1', taskId: 'task-1' };
  return new PaneStore(createTabRegistry([conversationTabProvider]), context, {
    isViewActive: () => true,
  });
}

describe('conversation tabs', () => {
  it('keep the session of a conversation open in another pane when a tab restored before it loaded closes', async () => {
    vi.useFakeTimers();
    const restored = newPane();
    const other = newPane();
    try {
      // Restored from a snapshot before the conversation loaded: the tab gets a placeholder
      // resource and closes itself on the next tick.
      restored.restoreSnapshot({
        tabs: [{ kind: 'conversation', tabId: 'restored', isPreview: false, conversationId: 'c1' }],
      });
      // The conversation loads and is open in another pane before that tick.
      conversations.conversations.set('c1', { data: { id: 'c1' }, seen: true, markSeen: () => {} });
      other.open('conversation', { conversationId: 'c1' });
      await vi.advanceTimersByTimeAsync(0);

      expect(restored.resolvedTabs).toEqual([]);
      expect(other.resolvedTabs).toHaveLength(1);
      expect(conversations.hydrateConversation).toHaveBeenCalledWith('c1');
      expect(conversations.dehydrateConversation).not.toHaveBeenCalled();

      other.closeTab(other.resolvedTabs[0]!.tabId);
      await vi.advanceTimersByTimeAsync(0);
      expect(conversations.dehydrateConversation).toHaveBeenCalledTimes(1);
    } finally {
      restored.dispose();
      other.dispose();
    }
  });
});

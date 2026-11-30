import { describe, expect, it } from 'vitest';
import type { TaskPaneLayoutState } from '@core/features/tasks/contributions/mementos';
import { sanitizePaneLayoutConversations } from './task-composition-state';

const layout = (tabs: TaskPaneLayoutState['groups'][number]['tabManager']['tabs']) =>
  ({
    version: '2',
    groups: [{ groupId: 'default', tabManager: { tabs, activeTabId: tabs[0]?.tabId } }],
    activeGroupId: 'default',
  }) as TaskPaneLayoutState;

describe('sanitizePaneLayoutConversations', () => {
  it('drops chat and subagent tabs of conversations that no longer exist', () => {
    const value = layout([
      { kind: 'acp-chat', tabId: 'chat-gone', conversationId: 'gone', isPreview: false },
      {
        kind: 'acp-subagent',
        tabId: 'sub-gone',
        conversationId: 'gone',
        sessionId: 'child-1',
        isPreview: false,
      },
      {
        kind: 'acp-subagent',
        tabId: 'sub-kept',
        conversationId: 'kept',
        sessionId: 'child-2',
        isPreview: false,
      },
    ]);

    const result = sanitizePaneLayoutConversations(value, new Set(['kept']));

    expect(result.groups[0]?.tabManager.tabs.map((tab) => tab.tabId)).toEqual(['sub-kept']);
    expect(result.groups[0]?.tabManager.activeTabId).toBe('sub-kept');
  });
});

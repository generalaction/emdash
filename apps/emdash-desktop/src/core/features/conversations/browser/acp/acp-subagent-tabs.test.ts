import { describe, expect, it, vi } from 'vitest';
import { taskPaneLayoutSnapshotSchema } from '@core/features/tasks/contributions/mementos';
import { closeSubagentTabsIn } from './acp-subagent-tabs';

function pane(tabs: Array<{ tabId: string; kind: string; conversationId: string }>) {
  const open = [...tabs];
  return {
    get resolvedTabs() {
      return open.map((tab) => ({
        tabId: tab.tabId,
        kind: tab.kind,
        resource: { store: { conversationId: tab.conversationId } },
      }));
    },
    closeTab: vi.fn((tabId: string) => {
      open.splice(
        open.findIndex((tab) => tab.tabId === tabId),
        1
      );
    }),
  };
}

describe('subagent tabs', () => {
  it('close with their conversation, in every pane, and leave other tabs alone', () => {
    const left = pane([
      { tabId: 'chat', kind: 'acp-chat', conversationId: 'c1' },
      { tabId: 'sub-1', kind: 'acp-subagent', conversationId: 'c1' },
      { tabId: 'other-sub', kind: 'acp-subagent', conversationId: 'c2' },
    ]);
    const right = pane([{ tabId: 'sub-2', kind: 'acp-subagent', conversationId: 'c1' }]);

    closeSubagentTabsIn({ groups: [{ pane: left }, { pane: right }] }, 'c1');

    expect(left.closeTab.mock.calls.map(([id]) => id)).toEqual(['sub-1']);
    expect(right.closeTab.mock.calls.map(([id]) => id)).toEqual(['sub-2']);
    expect(left.resolvedTabs.map((tab) => tab.tabId)).toEqual(['chat', 'other-sub']);
  });

  it('are kept in the saved pane layout', () => {
    const snapshot = {
      groups: [
        {
          groupId: 'default',
          tabManager: {
            tabs: [
              {
                kind: 'acp-subagent',
                tabId: 't1',
                conversationId: 'c1',
                sessionId: 'child-1',
                title: 'Explore',
                isPreview: false,
              },
            ],
            activeTabId: 't1',
          },
        },
      ],
      activeGroupId: 'default',
    };
    expect(taskPaneLayoutSnapshotSchema.parse(snapshot).groups[0]?.tabManager.tabs[0]).toEqual(
      snapshot.groups[0]!.tabManager.tabs[0]
    );
  });
});

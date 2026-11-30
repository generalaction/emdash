import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneStore } from '@core/primitives/workbench-shell/browser/tabs/pane-store';
import { releaseAcpChatResourceManager } from './acp-chat-resource-manager';
import { acpChatTabProvider } from './acp-chat-tab-provider';
import { acpSubagentTabProvider, type AcpSubagentTabResource } from './acp-subagent-tab-provider';

const layout = vi.hoisted(() => ({ groups: [] as Array<{ pane: unknown }> }));
const chatBootstrap = vi.hoisted(() => vi.fn());
const chatRetry = vi.hoisted(() => vi.fn());
const subagentRetry = vi.hoisted(() => vi.fn());
const chatState = vi.hoisted(() => ({ loadError: null as { kind: string } | null }));
vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({
  getTaskComposition: () => ({ paneLayout: layout }),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectHostAccess: () => undefined,
}));
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({ markConversationSeen: vi.fn() }),
}));
vi.mock('./acp-chat-store', () => ({
  AcpChatStore: class {
    constructor(
      readonly conversationId: string,
      readonly projectId: string,
      readonly taskId: string
    ) {}
    get loadError() {
      return chatState.loadError;
    }
    bootstrap() {
      chatBootstrap(this.conversationId);
    }
    retry() {
      chatRetry(this.conversationId);
    }
    dispose() {}
  },
}));
vi.mock('./acp-subagent-store', () => ({
  AcpSubagentStore: class {
    constructor(
      readonly conversationId: string,
      readonly sessionId: string,
      readonly projectId: string,
      readonly taskId: string
    ) {}
    bootstrap() {}
    retry() {
      subagentRetry(this.sessionId);
    }
    dispose() {}
  },
}));
vi.mock('./acp-chat-panel', () => ({ AcpChatPanel: () => null }));
vi.mock('./acp-subagent-panel', () => ({ AcpSubagentPanel: () => null }));
vi.mock('../conversation-agent-icon', () => ({ ConversationAgentIcon: () => null }));
vi.mock('@core/primitives/workbench-shell/browser/tabs/tab-bar/generic-tab-item', () => ({
  GenericTabDragPreview: () => null,
  GenericTabItem: () => null,
}));

afterEach(() => {
  releaseAcpChatResourceManager('task-1');
  layout.groups = [];
  chatBootstrap.mockClear();
  chatRetry.mockClear();
  subagentRetry.mockClear();
  chatState.loadError = null;
});

function paneWithChatAndSubagent() {
  const context = { viewId: 'task-1', projectId: 'project-1', taskId: 'task-1' };
  const pane = new PaneStore(
    createTabRegistry([acpChatTabProvider, acpSubagentTabProvider]),
    context,
    { isViewActive: () => true }
  );
  layout.groups = [{ pane }];
  pane.open('acp-chat', { conversationId: 'c1' });
  const chatTabId = pane.activeTabId!;
  pane.open('acp-subagent', { conversationId: 'c1', sessionId: 'child-1', title: 'Explore' });
  const subagentTabId = pane.activeTabId!;
  return { pane, chatTabId, subagentTabId };
}

describe('subagent tabs in a real pane', () => {
  it('start their conversation when shown without its chat tab, as after a restore', () => {
    const context = { viewId: 'task-1', projectId: 'project-1', taskId: 'task-1' };
    const pane = new PaneStore(createTabRegistry([acpSubagentTabProvider]), context, {
      isViewActive: () => true,
    });
    try {
      pane.open('acp-subagent', { conversationId: 'c1', sessionId: 'child-1' });
      expect(chatBootstrap).toHaveBeenCalledWith('c1');
    } finally {
      pane.dispose();
    }
  });

  it.each([
    ['failed', { kind: 'unavailable' }, ['c1']],
    ['running', null, []],
  ] as const)(
    'retry their conversation with them only when it %s to start',
    (_label, loadError, retried) => {
      const { pane, subagentTabId } = paneWithChatAndSubagent();
      try {
        chatState.loadError = loadError;
        const tab = pane.resolvedTabs.find((t) => t.tabId === subagentTabId);
        if (!tab) throw new Error('Missing subagent tab');
        (tab.resource as AcpSubagentTabResource).retry();
        expect(chatRetry.mock.calls.map(([id]) => id)).toEqual(retried);
        expect(subagentRetry).toHaveBeenCalledWith('child-1');
      } finally {
        pane.dispose();
      }
    }
  );

  it('close when the user closes their chat', () => {
    const { pane, chatTabId } = paneWithChatAndSubagent();
    try {
      pane.requestCloseTab(chatTabId);
      expect(pane.resolvedTabs).toEqual([]);
    } finally {
      pane.dispose();
    }
  });

  it('stay open when "close others" keeps the subagent tab', () => {
    const { pane, subagentTabId } = paneWithChatAndSubagent();
    try {
      pane.closeOthers(subagentTabId);
      expect(pane.resolvedTabs.map((tab) => tab.tabId)).toEqual([subagentTabId]);
    } finally {
      pane.dispose();
    }
  });
});

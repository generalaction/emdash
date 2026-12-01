import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneStore } from '@core/primitives/workbench-shell/browser/tabs/pane-store';
import {
  getAcpChatResourceManager,
  releaseAcpChatResourceManager,
} from './acp-chat-resource-manager';
import { acpChatTabProvider } from './acp-chat-tab-provider';
import { acpSubagentTabProvider, type AcpSubagentTabResource } from './acp-subagent-tab-provider';

const layout = vi.hoisted(() => ({ groups: [] as Array<{ pane: unknown }> }));
const chatBootstrap = vi.hoisted(() => vi.fn());
const chatRetry = vi.hoisted(() => vi.fn());
const subagentRetry = vi.hoisted(() => vi.fn());
const chatState = vi.hoisted(() => ({ loadError: null as { kind: string } | null }));
const chatStores = vi.hoisted(() => [] as Array<{ conversationId: string; disposals: number }>);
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
    disposals = 0;
    constructor(
      readonly conversationId: string,
      readonly projectId: string,
      readonly taskId: string
    ) {
      chatStores.push(this);
    }
    get loadError() {
      return chatState.loadError;
    }
    bootstrap() {
      chatBootstrap(this.conversationId);
    }
    retry() {
      chatRetry(this.conversationId);
    }
    dispose() {
      this.disposals++;
    }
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
  chatStores.length = 0;
  vi.useRealTimers();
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

  it('stay open, with their conversation, when "close others" keeps the subagent tab', () => {
    vi.useFakeTimers();
    const { pane, subagentTabId } = paneWithChatAndSubagent();
    try {
      pane.closeOthers(subagentTabId);
      expect(pane.resolvedTabs.map((tab) => tab.tabId)).toEqual([subagentTabId]);

      vi.advanceTimersByTime(PAST_GRACE_MS);
      expect(chatStores.map((store) => store.disposals)).toEqual([0]);
    } finally {
      pane.dispose();
    }
  });
});

/** Past the chat resource manager's disposal grace period. */
const PAST_GRACE_MS = 5_001;

function newPane() {
  const context = { viewId: 'task-1', projectId: 'project-1', taskId: 'task-1' };
  const pane = new PaneStore(
    createTabRegistry([acpChatTabProvider, acpSubagentTabProvider]),
    context,
    { isViewActive: () => true }
  );
  layout.groups = [{ pane }];
  return pane;
}

describe('the conversation a subagent tab holds', () => {
  it('stays alive while its chat tab is open after the subagent tab closes', () => {
    vi.useFakeTimers();
    const { pane, chatTabId, subagentTabId } = paneWithChatAndSubagent();
    try {
      const chat = getAcpChatResourceManager('task-1', 'project-1').get('c1');
      pane.setActiveTab(chatTabId);
      pane.requestCloseTab(subagentTabId);
      vi.advanceTimersByTime(PAST_GRACE_MS);

      expect(chatStores.map((store) => store.disposals)).toEqual([0]);
      expect(getAcpChatResourceManager('task-1', 'project-1').get('c1')).toBe(chat);

      pane.requestCloseTab(chatTabId);
      vi.advanceTimersByTime(PAST_GRACE_MS);
      expect(chatStores.map((store) => store.disposals)).toEqual([1]);
      expect(getAcpChatResourceManager('task-1', 'project-1').get('c1')).toBeUndefined();
    } finally {
      pane.dispose();
    }
  });

  it('is never disposed while one of its tabs is open, in random open and close orders', () => {
    // A seeded walk over the chat and subagent tabs (nested ones are just more sessions) of
    // two conversations. Set ACP_TAB_SEED to replay a failing walk.
    const replay = (globalThis as { process?: { env: Record<string, string | undefined> } }).process
      ?.env.ACP_TAB_SEED;
    const baseSeed = Number(replay ?? Math.floor(Math.random() * 2 ** 31));
    const walks = replay ? 1 : 50;
    for (let walk = 0; walk < walks; walk++) {
      const seed = baseSeed + walk;
      try {
        randomTabWalk(seed);
      } catch (error) {
        throw new Error(
          `Failed with ACP_TAB_SEED=${seed}: ${error instanceof Error ? error.message : error}`,
          { cause: error }
        );
      } finally {
        releaseAcpChatResourceManager('task-1');
        chatStores.length = 0;
        vi.useRealTimers();
      }
    }
  });
});

const WALK_TABS = [
  { kind: 'acp-chat', args: { conversationId: 'c1' } },
  { kind: 'acp-chat', args: { conversationId: 'c2' } },
  { kind: 'acp-subagent', args: { conversationId: 'c1', sessionId: 's1' } },
  { kind: 'acp-subagent', args: { conversationId: 'c1', sessionId: 's2' } },
  { kind: 'acp-subagent', args: { conversationId: 'c1', sessionId: 's2-nested' } },
  { kind: 'acp-subagent', args: { conversationId: 'c2', sessionId: 's3' } },
] as const;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomTabWalk(seed: number): void {
  vi.useFakeTimers();
  const random = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const pane = newPane();
  const manager = getAcpChatResourceManager('task-1', 'project-1');
  const steps: string[] = [];
  // Chat and subagent tab resources both expose their conversation's id on `store`.
  const openConversations = () =>
    new Set(pane.resolvedTabs.map((tab) => (tab.resource as AcpSubagentTabResource).store));

  const check = () => {
    for (const store of chatStores) {
      if (store.disposals > 1) throw new Error(`${store.conversationId} disposed twice`);
    }
    for (const { conversationId } of openConversations()) {
      const live = manager.get(conversationId) as { disposals: number } | undefined;
      if (!live || live.disposals > 0) {
        throw new Error(`${conversationId} disposed with a tab open after: ${steps.join(', ')}`);
      }
    }
  };

  for (let step = 0; step < 40; step++) {
    const tabs = pane.resolvedTabs;
    const roll = random();
    if (roll < 0.35 || tabs.length === 0) {
      const tab = pick(WALK_TABS);
      steps.push(`open ${Object.values(tab.args).join('/')}`);
      pane.open(tab.kind, tab.args);
    } else if (roll < 0.5) {
      steps.push('close (X)');
      pane.requestCloseTab(pick(tabs).tabId);
    } else if (roll < 0.6) {
      steps.push('close active (keyboard)');
      pane.closeActiveTab();
    } else if (roll < 0.65) {
      steps.push('close programmatically');
      pane.closeTab(pick(tabs).tabId);
    } else if (roll < 0.75) {
      steps.push('activate');
      pane.setActiveTab(pick(tabs).tabId);
    } else if (roll < 0.8) {
      steps.push('close others');
      pane.closeOthers(pick(tabs).tabId);
    } else if (roll < 0.85) {
      steps.push('restore snapshot');
      pane.restoreSnapshot(pane.snapshot);
    } else {
      const ms = Math.floor(random() * 7_000);
      steps.push(`wait ${ms}`);
      vi.advanceTimersByTime(ms);
    }
    check();
  }

  for (const tab of pane.resolvedTabs) pane.closeTab(tab.tabId);
  vi.advanceTimersByTime(PAST_GRACE_MS);
  for (const store of chatStores) {
    if (store.disposals !== 1) {
      throw new Error(`${store.conversationId} disposed ${store.disposals} times after all closed`);
    }
    if (manager.get(store.conversationId)) throw new Error(`${store.conversationId} still held`);
  }
  pane.dispose();
}

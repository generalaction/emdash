import { observer } from 'mobx-react-lite';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import type { TaskTabContext } from '@core/features/workbench/api/browser/tabs/task-tab-context';
import type {
  TabEntry,
  TabHandle,
  TabProvider,
  TabViewContext,
} from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { createTabProvider } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import type { MissingConversationTab } from './close-tab-on-membership-loss';
import { ConversationTabBarItem, ConversationTabBarItemDragPreview } from './conversation-tab-item';
import { ConversationTabResource } from './conversation-tab-resource';
import { ConversationsPanel } from './conversations-panel';
import { getConversationSessionManager } from './stores/conversation-session-manager';

export interface ConversationState {
  conversationId: string;
}

export interface ConversationOpenArgs {
  conversationId: string;
}

/**
 * Mounts ConversationsPanel unconditionally. Visibility is managed by PaneContent
 * via visibility:hidden + inert so PTY sessions survive tab switches.
 */
const ConversationTabContent = observer(function ConversationTabContent() {
  return <ConversationsPanel />;
});

export type ConversationTab = ConversationTabResource | MissingConversationTab;

export const conversationTabProvider: TabProvider<
  'conversation',
  ConversationState,
  ConversationTab,
  ConversationOpenArgs
> = createTabProvider({
  kind: 'conversation',
  mount: 'single',
  resourceKey: (s: ConversationState) => s.conversationId,

  onBeforeOpen: (args: ConversationOpenArgs): ConversationState | null => {
    return { conversationId: args.conversationId };
  },

  initialize(
    entry: TabEntry<ConversationState>,
    handle: TabHandle,
    ctx: TabViewContext
  ): ConversationTab {
    const taskCtx = ctx as TaskTabContext;
    const { conversationId } = entry.state;
    const store = conversationRegistry.get(taskCtx.taskId)?.conversations.get(conversationId);
    if (!store) {
      // Reopen and restore bypass onBeforeOpen, and a terminal tab needs its store. Never acquire
      // (and so hydrate) a conversation this task does not have; close the placeholder on the
      // next tick instead, unless its entry is replaced before then.
      const timer = setTimeout(() => void handle.close({ recordHistory: false }), 0);
      return { store: null, dispose: () => clearTimeout(timer) };
    }
    getConversationSessionManager(taskCtx.taskId).acquire(conversationId);
    return new ConversationTabResource(store, taskCtx.taskId, handle);
  },

  dispose(
    entry: TabEntry<ConversationState>,
    resource: ConversationTab,
    ctx: TabViewContext
  ): void {
    // A placeholder never acquired the session.
    if (!resource.store) return;
    const taskCtx = ctx as TaskTabContext;
    getConversationSessionManager(taskCtx.taskId).release(entry.state.conversationId);
  },

  commands: {
    rename: {
      label: 'Rename',
      exec: (resource: ConversationTab, name?: string) => {
        if (name && resource.store) resource.rename(name);
      },
    },
  },

  TabBarItem: ConversationTabBarItem,
  TabBarItemDragPreview: ConversationTabBarItemDragPreview,
  TabContent: ConversationTabContent,
});

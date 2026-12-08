import { observer } from 'mobx-react-lite';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import type { TaskTabContext } from '@core/features/workbench/api/browser/tabs/task-tab-context';
import type {
  ResolvedTab,
  TabBarItemProps,
  TabEntry,
  TabHandle,
  TabProvider,
  TabResource,
  TabViewContext,
} from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { createTabProvider } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import {
  GenericTabDragPreview,
  GenericTabItem,
} from '@core/primitives/workbench-shell/browser/tabs/tab-bar/generic-tab-item';
import {
  closeIfMissingConversation,
  closeTabOnMembershipLoss,
  type MissingConversationTab,
} from '../close-tab-on-membership-loss';
import { ConversationAgentIcon } from '../conversation-agent-icon';
import { getAcpChatResourceManager } from './acp-chat-resource-manager';
import type { AcpChatStore } from './acp-chat-store';
import { AcpSubagentPanel } from './acp-subagent-panel';
import { AcpSubagentStore } from './acp-subagent-store';
import { ACP_SUBAGENT_TAB_KIND, type AcpSubagentOpenArgs } from './acp-subagent-tabs';

export interface AcpSubagentState {
  conversationId: string;
  sessionId: string;
  title?: string;
}

/**
 * A read-only tab for one subagent; it owns its store. The subagent only exists while its
 * conversation runs, so the tab also holds the conversation's chat store and starts it, the
 * way the chat's own tab does, for a tab restored or opened without its chat.
 */
export class AcpSubagentTabResource implements TabResource {
  private disposed = false;

  constructor(
    readonly store: AcpSubagentStore,
    readonly title: string | undefined,
    private readonly parent: AcpChatStore,
    private readonly releaseParent: () => void
  ) {}

  /** Idempotent, as the tab engine disposes through the provider and then directly. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.store.dispose();
    this.releaseParent();
  }

  onActivate(): void {
    this.parent.bootstrap();
    this.store.bootstrap();
  }

  /** Retries the subagent, and first its conversation when that failed to start. */
  retry(): void {
    if (this.parent.loadError) this.parent.retry();
    this.store.retry();
  }
}

function providerIdOf(store: AcpSubagentStore): string {
  return (
    conversationRegistry.get(store.taskId)?.conversations.get(store.conversationId)?.data
      .providerId ?? ''
  );
}

function labelOf(resource: AcpSubagentTabResource): string {
  return resource.title?.trim() || 'Subagent';
}

export type AcpSubagentTab = AcpSubagentTabResource | MissingConversationTab;

const AcpSubagentTabBarItem = observer(function AcpSubagentTabBarItem({
  tab,
  host,
  ctx,
}: TabBarItemProps<AcpSubagentTab>) {
  if (!tab.resource.store) return null;
  return (
    <GenericTabItem
      tab={tab}
      host={host}
      ctx={ctx}
      label={labelOf(tab.resource)}
      preSlot={
        <ConversationAgentIcon
          providerId={providerIdOf(tab.resource.store)}
          isAcp={false}
          size={16}
        />
      }
    />
  );
});

const AcpSubagentTabBarItemDragPreview = observer(function AcpSubagentTabBarItemDragPreview({
  tab,
}: {
  tab: ResolvedTab<AcpSubagentTab>;
}) {
  if (!tab.resource.store) return null;
  return (
    <GenericTabDragPreview
      preSlot={
        <ConversationAgentIcon
          providerId={providerIdOf(tab.resource.store)}
          isAcp={false}
          size={16}
        />
      }
      label={labelOf(tab.resource)}
    />
  );
});

export const acpSubagentTabProvider: TabProvider<
  typeof ACP_SUBAGENT_TAB_KIND,
  AcpSubagentState,
  AcpSubagentTab,
  AcpSubagentOpenArgs
> = createTabProvider({
  kind: ACP_SUBAGENT_TAB_KIND,
  mount: 'single',
  resourceKey: (state: AcpSubagentState) => `${state.conversationId}:${state.sessionId}`,

  onBeforeOpen: (args: AcpSubagentOpenArgs): AcpSubagentState | null => ({
    conversationId: args.conversationId,
    sessionId: args.sessionId,
    ...(args.title ? { title: args.title } : {}),
  }),

  initialize(
    entry: TabEntry<AcpSubagentState>,
    handle: TabHandle,
    ctx: TabViewContext
  ): AcpSubagentTab {
    const taskCtx = ctx as TaskTabContext;
    const { conversationId, sessionId } = entry.state;
    const missing = closeIfMissingConversation(taskCtx.taskId, conversationId, handle);
    if (missing) return missing;
    const store = new AcpSubagentStore(
      conversationId,
      sessionId,
      taskCtx.projectId,
      taskCtx.taskId
    );
    const chats = getAcpChatResourceManager(taskCtx.taskId, taskCtx.projectId);
    const parent = chats.acquire(conversationId);
    const stopWatching = closeTabOnMembershipLoss(taskCtx.taskId, conversationId, handle);
    return new AcpSubagentTabResource(store, entry.state.title, parent, () => {
      stopWatching();
      chats.release(conversationId);
    });
  },

  dispose(_entry, resource): void {
    resource.dispose();
  },

  TabBarItem: AcpSubagentTabBarItem,
  TabBarItemDragPreview: AcpSubagentTabBarItemDragPreview,
  TabContent: observer(function AcpSubagentTabContent() {
    return <AcpSubagentPanel />;
  }),
});

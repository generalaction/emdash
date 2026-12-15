import type { ConversationStore } from '@core/features/conversations/api/browser/conversation-manager';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { getConversationSessionManager } from '@core/features/conversations/browser/stores/conversation-session-manager';
import { setTelemetryConversationScope } from '@core/primitives/telemetry/browser/telemetry-scope';
import type {
  TabHandle,
  TabResource,
} from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { closeTabOnMembershipLoss } from './close-tab-on-membership-loss';
import { renameConversationWithFeedback } from './rename-conversation';

/**
 * Domain resource for a single open conversation tab.
 *
 * Wraps ConversationStore, wires up:
 *  - Auto-close when the conversation is deleted from the registry.
 *  - Telemetry scope and mark-seen in onActivate().
 *
 * The PTY session lifecycle (hydrate/dehydrate) is managed separately by
 * ConversationSessionManager (called from the tab provider's initialize/dispose).
 */
export class ConversationTabResource implements TabResource {
  readonly store: ConversationStore;
  private readonly _taskId: string;
  private readonly stopWatchingMembership: () => void;

  constructor(store: ConversationStore, taskId: string, handle: TabHandle) {
    this.store = store;
    this._taskId = taskId;
    this.stopWatchingMembership = closeTabOnMembershipLoss(taskId, store.data.id, handle);
  }

  dispose(): void {
    this.stopWatchingMembership();
  }

  onClose(): void {
    if (!this.store.seen) this.store.markSeen();
  }

  onActivate(): void {
    setTelemetryConversationScope(this.store.data.id);
    if (!this.store.seen) {
      this.store.markSeen();
    }
    if (this.store.data.type === 'acp') return;

    if (!conversationRegistry.get(this._taskId)) return;
    // The host's ensure operation reattaches a surviving process or resumes a
    // lost one. Cached runtime observations can lag behind process exit.
    getConversationSessionManager(this._taskId).retryHydration(this.store.data.id);
  }

  rename(name: string): void {
    renameConversationWithFeedback(
      conversationRegistry.get(this._taskId),
      this.store.data.id,
      name
    );
  }
}

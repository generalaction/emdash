import type { ChatContext, ChatState } from '@emdash/chat-ui';
import {
  sessionConfigStateSchema,
  sessionStateSchema,
  transcriptSubagentSchema,
  type SessionConfigState,
  type SessionState,
  type TranscriptSubagent,
} from '@emdash/core/runtimes/acp/api/client';
import { createScope } from '@emdash/shared/concurrency';
import { action, makeObservable, observable, runInAction } from 'mobx';
import { getChatUiRuntime } from '@core/features/conversations/api/browser/chat/chat-ui-runtime';
import { getSharedChatContext } from '@core/features/conversations/api/browser/chat/shared-chat-context';
import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { log } from '@core/primitives/logging/browser/logger';
import { asValueSource, replicaValueState } from './acp-live-session';

const NO_PLAN = { getSnapshot: () => null, subscribe: () => () => {} };

/**
 * A subagent (ACP child session) of a conversation as a read-only chat: its live state and
 * committed history, folded into its own ChatState. There is no composer and no prompting.
 */
export class AcpSubagentStore {
  readonly chatContext: ChatContext = getSharedChatContext();
  readonly chatState: ChatState;
  loading = true;
  /** The runtime has no transcript for this subagent (yet, or any more). */
  unavailable = false;
  historyDropped = false;
  /** Mirrors whether the transcript shows no turns, which MobX cannot observe directly. */
  empty = true;
  /** The subagent's own config: its model and thinking level. */
  config: SessionConfigState | null = null;
  /** Its row in the transcript that announced it: title, run state, start and end. */
  info: TranscriptSubagent | null = null;
  private readonly scope;
  private started = false;
  private disposed = false;
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  /** The live feeds, kept so a retry can reconnect any that failed to connect. */
  private feeds: Array<{ refresh(): Promise<void> }> = [];

  constructor(
    readonly conversationId: string,
    readonly sessionId: string,
    readonly projectId: string,
    readonly taskId: string
  ) {
    const conversation = conversationRegistry.get(taskId)?.conversations.get(conversationId)?.data;
    this.scope = createScope({ label: `acp-subagent:${conversationId}:${sessionId}` });
    this.chatState = getChatUiRuntime().createChatState(this.chatContext, {
      uri: `${conversationId}#subagent:${sessionId}`,
      providerId: conversation?.providerId,
    });
    makeObservable(this, {
      loading: observable,
      unavailable: observable,
      historyDropped: observable,
      empty: observable,
      config: observable.ref,
      info: observable.ref,
      retry: action,
    });
  }

  /** Idempotent: subscribes to the subagent and loads its history once. */
  bootstrap(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    void this.connect();
  }

  retry(): void {
    if (this.disposed || this.historyDropped) return;
    this.loading = true;
    this.unavailable = false;
    if (!this.started || this.feeds.length === 0) {
      // The first connection failed before the feeds existed: connect again.
      this.started = false;
      this.bootstrap();
      return;
    }
    void Promise.all(this.feeds.map((feed) => feed.refresh())).catch((error) =>
      log.warn('Failed to reconnect ACP subagent', {
        conversationId: this.conversationId,
        sessionId: this.sessionId,
        error,
      })
    );
    void this.refresh();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    void this.scope.dispose();
    this.chatState.dispose();
  }

  private async connect(): Promise<void> {
    try {
      const client = (await getConversationsClient()).acp;
      if (this.disposed) return;
      const state = replicaValueState<SessionState>(
        client.subagent.state(
          { conversationId: this.conversationId, sessionId: this.sessionId },
          'state'
        ),
        sessionStateSchema,
        this.scope
      );
      const disconnect = getChatUiRuntime().connectSession(
        this.chatState,
        { plan: NO_PLAN, sessionState: asValueSource(state) },
        { onTurnCommitted: () => void this.refresh() }
      );
      this.scope.add(disconnect);
      const key = { conversationId: this.conversationId, sessionId: this.sessionId };
      const config = replicaValueState<SessionConfigState>(
        client.subagent.state(key, 'config'),
        sessionConfigStateSchema,
        this.scope
      );
      const info = replicaValueState<TranscriptSubagent | null>(
        client.subagent.state(key, 'info'),
        transcriptSubagentSchema.nullable(),
        this.scope
      );
      this.feeds = [state, config, info];
      this.scope.add(config.onChange((next) => runInAction(() => (this.config = next))));
      this.scope.add(info.onChange((next) => runInAction(() => (this.info = next))));
      this.scope.add(
        state.onChange((next) => {
          runInAction(() => this.syncEmpty());
          if (next.lifecycle !== 'ready') return;
          const dropped = next.transcript === null;
          runInAction(() => {
            if (dropped) {
              if (!this.historyDropped) this.chatState.transcript.reset();
              this.syncEmpty();
              this.loading = false;
              this.unavailable = true;
            }
            this.historyDropped = dropped;
          });
          if (!dropped && next.transcript && this.unavailable) void this.refresh();
        })
      );
      await this.refresh();
    } catch (error) {
      if (this.disposed) return;
      log.warn('Failed to open ACP subagent', {
        conversationId: this.conversationId,
        sessionId: this.sessionId,
        error,
      });
      runInAction(() => {
        this.loading = false;
        this.unavailable = true;
      });
    }
  }

  private refresh(): Promise<void> {
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      try {
        do {
          this.refreshAgain = false;
          await this.loadHistory();
        } while (this.refreshAgain && !this.disposed);
      } catch (error) {
        if (!this.disposed) {
          log.warn('Failed to load ACP subagent history', {
            conversationId: this.conversationId,
            sessionId: this.sessionId,
            error,
          });
          // Keep what is shown; offer Retry again.
          runInAction(() => {
            this.loading = false;
            this.unavailable = true;
          });
        }
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  private async loadHistory(): Promise<void> {
    const client = (await getConversationsClient()).acp;
    const page = await client.loadHistory({
      conversationId: this.conversationId,
      subagentSessionId: this.sessionId,
      limit: 500,
    });
    if (this.disposed || this.historyDropped) return;
    runInAction(() => {
      this.loading = false;
      if (!page.success || page.data.kind === 'unavailable') {
        this.unavailable = true;
        return;
      }
      this.unavailable = false;
      this.chatState.transcript.applyPage(page.data);
      this.syncEmpty();
    });
  }

  private syncEmpty(): void {
    const transcript = this.chatState.transcript.state;
    this.empty = transcript.displayTurns.length === 0 && transcript.activeTurnSnapshot === null;
  }
}

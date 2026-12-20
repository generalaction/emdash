import {
  formatHostRef,
  LOCAL_HOST_REF,
  type SerializedHostRef,
} from '@emdash/core/primitives/host/api';
import type { SessionSummary } from '@emdash/core/runtimes/acp/api/client';
import type { TuiSessionList } from '@emdash/core/runtimes/tui-agents/api';
import { createScope, KeyedMutex, type Disposable } from '@emdash/shared/concurrency';
import { ReplicaLog } from '@emdash/wire/live';
import { observe, remote } from '@emdash/wire/state';
import { action, computed, makeObservable, observable, reaction, runInAction } from 'mobx';
import { conversationsContract } from '@core/features/conversations/api';
import type { AcpDraftState } from '@core/features/conversations/contributions/mementos';
// TODO(conversations-extraction): Inject file-link handlers instead of importing task editor plumbing.
import { makeFileLinkHandlers } from '@core/features/editor/api/browser/open-file-in-file-editor';
import {
  classifyLiveRuntimeObservation,
  type LiveRuntimeObservation,
} from '@core/features/projects/api/browser/live-runtime-observation';
import type { ProjectHostAccess } from '@core/features/projects/api/browser/stores/project-context';
import { FailedInputLog } from '@core/features/terminals/api/browser/pty/dropped-input-log';
import type { FrontendPtyConnector } from '@core/features/terminals/api/browser/pty/pty';
import {
  HELD_INPUT_MAX_AGE_MS,
  HELD_INPUT_MAX_CHARS,
  PtySession,
} from '@core/features/terminals/api/browser/pty/pty-session';
import { createXtermLogSink } from '@core/features/terminals/api/browser/pty/xterm-log-sink';
import { type AgentStatus, type NotificationType } from '@core/primitives/agents/api';
import { Resource } from '@core/primitives/async-resource/browser/resource';
import {
  type Conversation,
  type ConversationEvent,
  type CreateConversationParams,
} from '@core/primitives/conversations/api';
import { makePtySessionId } from '@core/primitives/pty/api';
import { notifyPtyInputRefused } from '@core/primitives/pty/browser/notify-input-refused';
import { getConversationsClient } from './client';

/**
 * Supplies measured terminal dimensions for a conversation's PTY spawn.
 * Injected by the workbench composition (which owns the pane layout); may wait
 * briefly for the pane's first measurement. Resolves null when no measurement
 * is available in time, in which case the spawn falls back to the backend
 * default size.
 */
export type ConversationInitialSizeResolver = (
  conversationId?: string
) => Promise<{ cols: number; rows: number } | null>;

/** Only local chats that still had queued IDs when their last tab expired. */
export interface PendingAcpReturn {
  edit?: { id: string; text: string };
  suspend?(manager: ConversationManagerStore, conversationId: string): void;
  onNonSuspended?(): void;
  dispose?(): void;
  pending?: Promise<void>;
  seed?: AcpDraftState;
  restoredIds?: Set<string>;
}

export class ConversationManagerStore implements Disposable {
  private _initialSizeResolver: ConversationInitialSizeResolver | null = null;
  private offAgentStatusChanged: (() => void) | null = null;
  private offTuiSessionState: (() => void) | null = null;
  private offAcpSessionState: (() => void) | null = null;
  private offConversationCreated: (() => void) | null = null;
  private offConversationChanges: (() => void) | null = null;
  private offConversationDeleted: (() => void) | null = null;
  private readonly _disposeHostReaction: () => void;
  private _hasObservedTuiSessions = false;
  private _hasObservedAcpSessions = false;
  private _disposed = false;
  private _membershipChangesDuringLoad: Set<string> | null = null;
  private _titlesDuringLoad: Map<string, string> | null = null;
  private readonly acpRenames = new KeyedMutex();
  private readonly _pendingDeletions = new Map<string, { confirmed: boolean }>();

  /** Data layer: plain Conversation records loaded from the main process. */
  readonly list: Resource<Conversation[]>;
  /** Runtime state stores reconciled from successful loads and conversation events. */
  conversations = observable.map<string, ConversationStore>();
  /** Session layer keyed by conversation id — created alongside data, connected lazily. */
  sessions = observable.map<string, PtySession>();
  activeTuiSessionIds = observable.set<string>();
  readonly pendingAcpReturns = new Map<string, PendingAcpReturn>();
  activeAcpSessionIds = observable.set<string>();

  constructor(
    private readonly projectId: string,
    private readonly taskId: string,
    preloaded: Conversation[] | undefined,
    private readonly sessionHost: () => SerializedHostRef,
    readonly hostAccess?: ProjectHostAccess
  ) {
    makeObservable<ConversationManagerStore, '_hasObservedAcpSessions' | '_hasObservedTuiSessions'>(
      this,
      {
        conversations: observable,
        sessions: observable,
        activeTuiSessionIds: observable,
        activeAcpSessionIds: observable,
        _hasObservedTuiSessions: observable,
        _hasObservedAcpSessions: observable,
        activeSessionIds: computed,
        taskStatus: computed,
        runtimeObservation: computed,
      }
    );

    const hasPreloaded = preloaded !== undefined;
    this.list = new Resource<Conversation[]>(
      () => this.loadConversations(),
      hasPreloaded ? [] : [{ kind: 'demand' }],
      hasPreloaded ? { init: preloaded } : undefined
    );

    // When preloaded data is available, populate the maps synchronously so
    // they are accessible immediately, including inside an outer MobX action.
    if (preloaded) {
      runInAction(() => {
        for (const conversation of preloaded) {
          this.addConversation(conversation);
        }
      });
    }
    this._disposeHostReaction = reaction(
      () => this.hostAccess?.state,
      (state) => {
        if (state?.kind !== 'ready') return;
        for (const session of this.sessions.values()) session.resumeIfRequested();
      }
    );

    this.offAgentStatusChanged = this.listenToAgentStatusChanged();
    this.offTuiSessionState = this.listenToTuiSessionState();
    this.offAcpSessionState = this.listenToAcpSessionState();
    this.offConversationCreated = this.listenToConversationCreated();
    this.offConversationChanges = this.listenToConversationChanges();
    this.offConversationDeleted = this.listenToConversationDeleted();
    if (!hasPreloaded) void this.list.load();
  }

  private addConversation(conversation: Conversation): void {
    if (this._disposed || this._pendingDeletions.has(conversation.id)) return;
    this._membershipChangesDuringLoad?.add(conversation.id);
    if (!this.conversations.has(conversation.id)) {
      this.conversations.set(conversation.id, new ConversationStore(conversation));
    }
    if (!this.sessions.has(conversation.id)) {
      this.sessions.set(conversation.id, this.createSession(conversation));
    }
  }

  private removeConversation(conversationId: string, dispose = true): void {
    this._membershipChangesDuringLoad?.add(conversationId);
    const conversation = this.conversations.get(conversationId);
    const session = this.sessions.get(conversationId);
    this.removePendingAcpReturn(conversationId);
    this.conversations.delete(conversationId);
    this.sessions.delete(conversationId);
    if (dispose) {
      conversation?.dispose();
      session?.destroy();
    }
  }

  private async loadConversations(): Promise<Conversation[]> {
    const changed = new Set<string>();
    this._membershipChangesDuringLoad = changed;
    const titles = new Map<string, string>();
    this._titlesDuringLoad = titles;
    try {
      const data = await (
        await getConversationsClient()
      ).getConversationsForTask({
        projectId: this.projectId,
        taskId: this.taskId,
      });
      if (this._disposed) return data;
      runInAction(() => {
        const present = new Set(data.map((conversation) => conversation.id));
        for (const id of this.conversations.keys()) {
          if (!present.has(id) && !changed.has(id)) this.removeConversation(id);
        }
        for (const conversation of data) {
          if (changed.has(conversation.id)) continue;
          if (conversation.type === 'acp') {
            // A live title may have arrived before even the first list created the store.
            conversation.title = titles.get(conversation.id) ?? conversation.title;
            const existing = this.conversations.get(conversation.id);
            if (existing) existing.data.title = conversation.title;
          }
          this.addConversation(conversation);
        }
      });
      return data;
    } finally {
      this._membershipChangesDuringLoad = null;
      this._titlesDuringLoad = null;
    }
  }

  private subscribeConversationEvents(onEvent: (event: ConversationEvent) => void): () => void {
    if (typeof window === 'undefined') return () => {};
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void getConversationsClient().then(async (client) => {
      const nextUnsubscribe = await client.events.subscribe(undefined, {
        onEvent: (event) => {
          if (!disposed) onEvent(event);
        },
        onGap: () => {
          if (!disposed) this.list.invalidate();
        },
      });
      if (disposed) nextUnsubscribe();
      else unsubscribe = nextUnsubscribe;
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }

  private listenToAgentStatusChanged(): () => void {
    return this.subscribeConversationEvents((payload) => {
      if (payload.type !== 'agent-status-changed') return;
      if (payload.taskId !== this.taskId) return;
      const conversationStore = this.conversations.get(payload.conversationId);
      if (!conversationStore) return;

      runInAction(() => {
        conversationStore.status = payload.status;
        conversationStore.seen = payload.seen;
        if (payload.status !== 'awaiting-input') {
          conversationStore.lastNotificationType = null;
        }
      });
    });
  }

  private listenToTuiSessionState(): () => void {
    if (typeof window === 'undefined') return () => {};
    let currentScope: ReturnType<typeof createScope> | undefined;
    const disposeReaction = reaction(
      () => ({ host: this.sessionHost(), accessKind: this.hostAccess?.state.kind }),
      ({ host, accessKind }) => {
        void currentScope?.dispose();
        currentScope = undefined;
        if (accessKind !== undefined && accessKind !== 'ready') return;
        currentScope = createScope({ label: `conversation-manager:tui-sessions:${host}` });
        const scope = currentScope;
        void (async () => {
          const client = await getConversationsClient();
          if (scope.disposed) return;
          const sessions = remote(conversationsContract.tui.sessions, client.tui.sessions, {
            scope,
            lingerMs: 15_000,
          });
          const member = sessions({ host, projectId: this.projectId });
          observe(
            member.states.list,
            (snapshot) => this.handleTuiSessionListChanged(snapshot.value ?? {}),
            { scope }
          );
        })();
      },
      { fireImmediately: true }
    );
    return () => {
      disposeReaction();
      void currentScope?.dispose();
    };
  }

  private handleTuiSessionListChanged(list: TuiSessionList): void {
    runInAction(() => {
      this._hasObservedTuiSessions = true;
      this.activeTuiSessionIds.clear();
      for (const [conversationId, session] of Object.entries(list)) {
        if (session.status === 'starting' || session.status === 'running') {
          this.activeTuiSessionIds.add(conversationId);
        }
      }
    });
  }

  get localAcpGeneration(): number | undefined {
    const state = this.hostAccess?.state;
    if (
      this._disposed ||
      state?.kind !== 'ready' ||
      this.sessionHost() !== formatHostRef(LOCAL_HOST_REF)
    )
      return;
    return state.hostGeneration;
  }

  private listenToAcpSessionState(): () => void {
    if (typeof window === 'undefined') return () => {};
    let currentScope: ReturnType<typeof createScope> | undefined;
    const disposeReaction = reaction(
      () => ({
        host: this.sessionHost(),
        accessKind: this.hostAccess?.state.kind,
        generation: this.localAcpGeneration,
      }),
      ({ host, accessKind, generation }, previous) => {
        if (generation !== previous?.generation) this.clearPendingAcpReturns();
        if (
          previous?.host === host &&
          previous.accessKind === accessKind &&
          previous.generation !== generation
        )
          return;
        void currentScope?.dispose();
        currentScope = undefined;
        if (accessKind !== undefined && accessKind !== 'ready') return;
        currentScope = createScope({ label: `conversation-manager:acp-sessions:${host}` });
        const scope = currentScope;
        void (async () => {
          const client = await getConversationsClient();
          if (scope.disposed) return;
          const sessions = remote(conversationsContract.acp.sessions, client.acp.sessions, {
            scope,
            lingerMs: 15_000,
          });
          const member = sessions({ host, projectId: this.projectId });
          observe(
            member.states.list,
            (snapshot) => {
              if (scope.disposed) return;
              if (snapshot.status !== 'live') this.clearPendingAcpReturns();
              this.handleAcpSessionListChanged(snapshot.value ?? {});
            },
            { scope }
          );
        })();
      },
      { fireImmediately: true }
    );
    return () => {
      disposeReaction();
      void currentScope?.dispose();
    };
  }

  private handleAcpSessionListChanged(list: Record<string, SessionSummary>): void {
    runInAction(() => {
      // A dequeue can precede a refusal. Zero is not a delivery receipt.
      for (const [id, entry] of this.pendingAcpReturns) {
        if (!list[id] || !this.conversations.has(id)) this.removePendingAcpReturn(id);
        else if (list[id].suspended) entry.suspend?.(this, id);
        else entry.onNonSuspended?.();
      }
      this._hasObservedAcpSessions = true;
      this.activeAcpSessionIds.clear();
      for (const [conversationId, session] of Object.entries(list)) {
        if (session.lifecycle !== 'closed') {
          this.activeAcpSessionIds.add(conversationId);
        }
      }
    });
  }

  private listenToConversationCreated(): () => void {
    return this.subscribeConversationEvents((event) => {
      if (event.type !== 'created') return;
      const { conversation } = event;
      if (conversation.taskId !== this.taskId || conversation.projectId !== this.projectId) return;
      runInAction(() => {
        this.addConversation(conversation);
      });
    });
  }

  private listenToConversationChanges(): () => void {
    return this.subscribeConversationEvents((event) => {
      if (event.type !== 'changed') return;
      if (event.taskId !== this.taskId) return;
      if (event.changes.title !== undefined) {
        this._titlesDuringLoad?.set(event.conversationId, event.changes.title);
      }
      const store = this.conversations.get(event.conversationId);
      if (!store) return;
      runInAction(() => {
        Object.assign(store.data, event.changes);
      });
    });
  }

  private listenToConversationDeleted(): () => void {
    return this.subscribeConversationEvents((event) => {
      if (event.type !== 'deleted') return;
      if (event.taskId !== this.taskId || event.projectId !== this.projectId) return;
      const pending = this._pendingDeletions.get(event.conversationId);
      if (pending) pending.confirmed = true;
      runInAction(() => this.removeConversation(event.conversationId));
    });
  }

  get taskStatus(): AgentStatus | null {
    let hasWorking = false;
    let hasUnseenError = false;
    let hasUnseenCompleted = false;
    for (const conversation of this.conversations.values()) {
      if (!conversation.seen && conversation.status === 'awaiting-input') return 'awaiting-input';
      if (conversation.status === 'working') hasWorking = true;
      if (!conversation.seen && conversation.status === 'error') hasUnseenError = true;
      if (!conversation.seen && conversation.status === 'completed') hasUnseenCompleted = true;
    }
    if (hasWorking) return 'working';
    if (hasUnseenError) return 'error';
    if (hasUnseenCompleted) return 'completed';
    return null;
  }

  get activeSessionIds(): Set<string> {
    return new Set([...this.activeTuiSessionIds, ...this.activeAcpSessionIds]);
  }

  get runtimeObservation(): LiveRuntimeObservation<{
    activeTuiSessionIds: string[];
    activeAcpSessionIds: string[];
  }> {
    const observed =
      this._hasObservedTuiSessions || this._hasObservedAcpSessions
        ? {
            activeTuiSessionIds: [...this.activeTuiSessionIds],
            activeAcpSessionIds: [...this.activeAcpSessionIds],
          }
        : undefined;
    return classifyLiveRuntimeObservation(
      this.hostAccess?.state ?? { kind: 'ready', hostGeneration: 0 },
      observed
    );
  }

  isSessionActive(conversationId: string): boolean {
    return (
      this.activeTuiSessionIds.has(conversationId) || this.activeAcpSessionIds.has(conversationId)
    );
  }

  /**
   * Injected by the owning composition so PTY spawns can start at the pane's
   * measured size instead of the backend default. Pass null to detach.
   */
  setInitialSizeResolver(resolver: ConversationInitialSizeResolver | null): void {
    this._initialSizeResolver = resolver;
  }

  private async resolveInitialSize(
    conversationId?: string
  ): Promise<{ cols: number; rows: number } | undefined> {
    const resolver = this._initialSizeResolver;
    if (!resolver) return undefined;
    try {
      return (await resolver(conversationId)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  async createConversation(params: CreateConversationParams): Promise<Conversation> {
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    // ACP conversations start lazily and have no PTY, so skip the size wait.
    const initialSize =
      params.type === 'acp'
        ? params.initialSize
        : (params.initialSize ?? (await this.resolveInitialSize()));
    const result = await (
      await getConversationsClient()
    ).createConversation({ ...params, initialSize });
    if (!result.success) throw new Error(result.error.type);
    const conversation = result.data;
    runInAction(() => {
      this.addConversation(conversation);
    });
    return conversation;
  }

  async hydrateConversation(conversationId: string): Promise<void> {
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    // Hydrate is a no-op spawn-wise for ACP conversations; only PTY-backed
    // conversations benefit from waiting on a pane measurement.
    const isPty = this.conversations.get(conversationId)?.data.type !== 'acp';
    const initialSize = isPty ? await this.resolveInitialSize(conversationId) : undefined;
    const result = await (
      await getConversationsClient()
    ).hydrateConversation({
      projectId: this.projectId,
      taskId: this.taskId,
      conversationId,
      initialSize,
    });
    if (!result.success) throw new Error(result.error.type);
  }

  async dehydrateConversation(conversationId: string): Promise<void> {
    const session = this.sessions.get(conversationId);
    session?.dispose();
    if (this.hostAccess?.liveAction.kind === 'disabled') return;
    const result = await (
      await getConversationsClient()
    ).dehydrateConversation({
      projectId: this.projectId,
      taskId: this.taskId,
      conversationId,
    });
    if (!result.success) throw new Error(conversationErrorMessage(result.error));
  }

  async deleteConversation(conversationId: string): Promise<void> {
    const store = this.conversations.get(conversationId);
    const session = this.sessions.get(conversationId);
    if (!store) return;
    const pending = { confirmed: false };
    this._pendingDeletions.set(conversationId, pending);
    // Retain the original stores until the command settles so failure can roll back.
    runInAction(() => this.removeConversation(conversationId, false));
    let restored = false;

    try {
      await (
        await getConversationsClient()
      ).deleteConversation({
        projectId: this.projectId,
        taskId: this.taskId,
        conversationId,
      });
    } catch (err) {
      if (!pending.confirmed && !this._disposed) {
        runInAction(() => {
          this.conversations.set(conversationId, store);
          if (session) this.sessions.set(conversationId, session);
        });
        restored = true;
      }
      throw err;
    } finally {
      this._pendingDeletions.delete(conversationId);
      this._membershipChangesDuringLoad?.add(conversationId);
      if (!restored) {
        store.dispose();
        session?.destroy();
      }
    }
  }

  async killSession(conversationId: string): Promise<void> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) return;
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    const client = await getConversationsClient();
    const result =
      conversation.data.type === 'acp'
        ? await client.acp.terminate({ conversationId })
        : await client.tui.kill({ conversationId });
    if (!result.success) {
      throw new Error(
        conversationErrorMessage(result.error, `Failed to kill session '${conversationId}'`)
      );
    }
    runInAction(() => {
      this.activeAcpSessionIds.delete(conversationId);
      this.activeTuiSessionIds.delete(conversationId);
    });
  }

  async renameConversation(conversationId: string, name: string): Promise<void> {
    const store = this.conversations.get(conversationId);
    if (!store) return;

    if (store.data.type === 'acp') {
      // Preserve local edit order. Only the host mirror changes the title, so a late
      // response or rejection cannot overwrite a newer observation.
      return this.acpRenames.runExclusive(conversationId, async () => {
        const client = await getConversationsClient();
        await client.renameConversation({ conversationId, name });
      });
    }

    const previousTitle = store.data.title;

    runInAction(() => {
      store.data.title = name;
    });

    try {
      await (
        await getConversationsClient()
      ).renameConversation({
        conversationId,
        name,
      });
    } catch (err) {
      runInAction(() => {
        store.data.title = previousTitle;
      });
      throw err;
    }
  }

  dispose(): void {
    this._disposed = true;
    this.clearPendingAcpReturns();
    this.list.dispose();
    this._disposeHostReaction();
    this.offAgentStatusChanged?.();
    this.offAgentStatusChanged = null;
    this.offTuiSessionState?.();
    this.offTuiSessionState = null;
    this.offAcpSessionState?.();
    this.offAcpSessionState = null;
    this.offConversationCreated?.();
    this.offConversationCreated = null;
    this.offConversationChanges?.();
    this.offConversationChanges = null;
    this.offConversationDeleted?.();
    this.offConversationDeleted = null;
    for (const session of this.sessions.values()) {
      session.destroy();
    }
  }

  private removePendingAcpReturn(conversationId: string): void {
    const entry = this.pendingAcpReturns.get(conversationId);
    entry?.dispose?.();
    this.pendingAcpReturns.delete(conversationId);
  }

  private clearPendingAcpReturns(): void {
    for (const entry of this.pendingAcpReturns.values()) entry.dispose?.();
    this.pendingAcpReturns.clear();
  }

  private createSession(conversation: Conversation): PtySession {
    const handlers = makeFileLinkHandlers(conversation.projectId, conversation.taskId, {
      target: 'right',
    });
    const connector =
      conversation.type === 'acp'
        ? createNoopConnector()
        : createTuiAgentsConnector(conversation.id, () => {
            const state = this.hostAccess?.state;
            return !state ? 0 : state.kind === 'ready' ? state.hostGeneration : undefined;
          });
    return new PtySession(
      makePtySessionId(conversation.projectId, conversation.taskId, conversation.id),
      undefined,
      handlers.onOpenFile,
      handlers.onOpenExternal,
      connector,
      () => this.hostAccess?.liveAction.kind !== 'disabled',
      conversation.type === 'acp'
        ? undefined
        : {
            onInputRefused: (reason) =>
              notifyPtyInputRefused(reason, {
                maxChars: HELD_INPUT_MAX_CHARS,
                maxAgeMs: HELD_INPUT_MAX_AGE_MS,
              }),
          }
    );
  }
}

function conversationErrorMessage(
  error: { type: string; message?: string },
  fallback = `Conversation operation failed: ${error.type}`
): string {
  return error.message ?? fallback;
}

function createNoopConnector(): FrontendPtyConnector {
  return {
    connect() {
      return () => {};
    },
  };
}

export function createTuiAgentsConnector(
  conversationId: string,
  generation: () => number | undefined
): FrontendPtyConnector {
  let clientPromise: ReturnType<typeof getConversationsClient> | null = null;
  const failedInput = new FailedInputLog(
    'ConversationManagerStore: TUI input calls failed or could not be confirmed',
    { conversationId }
  );
  const client = () => {
    clientPromise ??= getConversationsClient();
    return clientPromise;
  };
  return {
    async connect(terminal) {
      const runtime = await client();
      const binding = new ReplicaLog(runtime.tui.output.handle({ conversationId }), {
        store: createXtermLogSink(terminal),
      });
      try {
        await binding.ready;
      } catch (error) {
        void binding.dispose();
        throw error;
      }
      return () => {
        failedInput.flush();
        void binding.dispose();
      };
    },
    sendInput(data: string) {
      const sentGeneration = generation();
      void failedInput.track(data, async () => {
        if (sentGeneration === undefined) return;
        const runtime = await client();
        if (generation() !== sentGeneration) return;
        return runtime.tui.sendInput({ conversationId, data });
      });
    },
    flushInput() {
      failedInput.flush();
    },
    resize(cols: number, rows: number) {
      void client().then((runtime) => runtime.tui.resize({ conversationId, cols, rows }));
    },
  };
}

export class ConversationStore {
  data: Conversation;
  status: AgentStatus;
  seen: boolean;
  lastNotificationType: NotificationType | null = null;

  constructor(conversation: Conversation) {
    this.data = conversation;
    this.status = conversation.agentStatus ?? 'idle';
    this.seen = conversation.agentStatusSeen ?? true;
    makeObservable(this, {
      data: observable,
      status: observable,
      seen: observable,
      lastNotificationType: observable,
      setStatus: action,
      setAwaitingInput: action,
      setWorking: action,
      clearWorking: action,
      markSeen: action,
      isInitialConversation: computed,
      indicatorStatus: computed,
    });
  }

  get isInitialConversation(): boolean {
    return this.data.isInitialConversation === true;
  }

  get indicatorStatus(): AgentStatus | null {
    if (this.status === 'working') return 'working';
    if (this.seen) return null;
    if (this.status === 'awaiting-input') return 'awaiting-input';
    if (this.status === 'error') return 'error';
    if (this.status === 'completed') return 'completed';
    return null;
  }

  setStatus(status: AgentStatus) {
    this.status = status;
    this.seen = status === 'idle' || status === 'working';
    if (status !== 'awaiting-input') {
      this.lastNotificationType = null;
    }
  }

  setAwaitingInput(notificationType: NotificationType) {
    this.lastNotificationType = notificationType;
    this.setStatus('awaiting-input');
  }

  setWorking() {
    if (this.status === 'awaiting-input' && this.lastNotificationType === 'permission_prompt') {
      return;
    }
    this.lastNotificationType = null;
    this.setStatus('working');
  }

  clearWorking() {
    if (this.status === 'working' || this.status === 'awaiting-input') {
      this.setStatus('idle');
    }
  }

  markSeen() {
    this.seen = true;
    void getConversationsClient().then((client) =>
      client.markConversationSeen({ conversationId: this.data.id })
    );
  }

  dispose() {
    // Session is managed by ConversationManagerStore.sessions — nothing to do here.
  }
}

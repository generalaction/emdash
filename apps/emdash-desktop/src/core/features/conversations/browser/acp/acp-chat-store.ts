import type { ChatContext, ChatImageAttachment, ChatState, ChatView } from '@emdash/chat-ui';
import {
  authRequiredErrorSchema,
  sessionNotFoundErrorSchema,
  type AcpSessionStartMode,
  type PromptAttachment,
  type ProviderConfigOption,
  type QueuedPrompt,
  type SessionMcpServer,
} from '@emdash/core/runtimes/acp/api/client';
import type { AttachmentMimeType, AttachmentRef } from '@emdash/core/services/attachments/api';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { systemClock } from '@emdash/shared/scheduling';
import {
  PromptEditorModel,
  type CommandItem,
  type ComposerQueuedPrompt,
  type ComposerQueuedPromptEdit,
} from '@emdash/ui/react/components';
import { toast } from '@emdash/ui/react/primitives';
import { WireError, type BlobSource } from '@emdash/wire/rpc';
import { action, computed, makeObservable, observable, reaction, runInAction } from 'mobx';
import { getAgentsClient, hostRefFromConnectionId } from '@core/features/agents/api/browser/client';
import {
  consumePrefetchedAcpHistory,
  consumeResolvedPrefetchedAcpHistory,
  invalidatePrefetchedAcpHistory,
} from '@core/features/conversations/api/browser/acp-transcript-prefetch';
import {
  registerConversationCommands,
  unregisterConversationCommands,
} from '@core/features/conversations/api/browser/chat/advertised-command-provider';
import { getChatUiRuntime } from '@core/features/conversations/api/browser/chat/chat-ui-runtime';
import { getSharedChatContext } from '@core/features/conversations/api/browser/chat/shared-chat-context';
import {
  getConversationsClient,
  type ConversationsClient,
} from '@core/features/conversations/api/browser/client';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import {
  ACP_DRAFT_MAX_LENGTH,
  acpDraftMemento,
  type AcpDraftState,
} from '@core/features/conversations/contributions/mementos';
import { conversationSubject } from '@core/features/conversations/contributions/subject';
import type { ProjectHostAccess } from '@core/features/projects/api/browser/stores/project-context';
import { getProjectSshConnectionId } from '@core/features/projects/api/browser/stores/project-selectors';
import { getHostClient } from '@core/primitives/desktop-host/browser/host-client';
import { log } from '@core/primitives/logging/browser/logger';
import {
  getMementoClient,
  type MementoHandle,
  type SubjectSpace,
} from '@core/primitives/mementos/browser';
import type { AcpChatStateCache } from './acp-chat-state-cache';
import {
  AcpLiveSession,
  AcpPromptDeliveryUnknownError,
  AcpStartError,
  asValueSource,
} from './acp-live-session';
import { bindSessionTerminalOutputs } from './acp-terminal-output-binding';
import { watchReturnedPrompts } from './returned-prompts-handback';

export interface AgentAffordances {
  isWorking: boolean;
  isBusy: boolean;
  isResuming: boolean;
  hasPendingPermission: boolean;
  canSubmit: boolean;
  canCancel: boolean;
}

type StoredPromptAttachment = Extract<PromptAttachment, { type: 'attachment' }>;

const draftAttachmentDataUrlCache = new Map<string, string>();

export type AcpPromptAttachment = {
  ref: StoredPromptAttachment;
  previewUrl?: string;
};

type AcpAttachmentUploadMetadata = {
  mimeType: AttachmentMimeType;
  name?: string;
};

export type AcpAttachmentUploadInput = AcpAttachmentUploadMetadata &
  (
    | { data: Uint8Array; source?: never; size?: never }
    | { data?: never; source: BlobSource; size?: number }
  );

type PermissionQueueItem = {
  requestId: string;
  title: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
};

export type AcpLoadError =
  | { kind: 'auth_required'; message: string }
  | { kind: 'session_not_found'; message: string }
  | { kind: 'unavailable'; message: string }
  | { kind: 'history_unavailable'; message: string }
  | { kind: 'generic'; message: string };

export class AcpChatStore {
  readonly chatContext: ChatContext;
  readonly chatState: ChatState;
  readonly composerModel = new PromptEditorModel();

  session: AcpLiveSession | null = null;
  historyLoading = true;
  historyKnown: boolean;
  loadError: AcpLoadError | null = null;
  messageCount = 0;
  private readonly _draftText = observable.box('');
  get draftText(): string {
    return this._draftText.get();
  }
  draftAttachments: AcpPromptAttachment[] = [];
  unconfirmedPromptIds: string[] = [];
  queuedPromptEdit: ComposerQueuedPromptEdit | null = null;
  queuedPromptEditFailed = false;
  savingQueuedPromptEdit = false;

  private _view: ChatView | null = null;
  private _bootstrapped = false;
  private readonly _commandNames = () => this.commands.map((command) => command.name);
  private _unsubs: Array<() => void> = [];
  private readonly _scope: Scope;
  private readonly _lastProviderOptions = observable.box<ProviderConfigOption[] | undefined>(
    undefined,
    { deep: false }
  );
  private readonly _draftSpace: SubjectSpace<'conversation'>;
  private readonly _draftHandle: MementoHandle<AcpDraftState>;
  private readonly _disposeComposerSubscription: () => void;
  private readonly _disposeHostReaction: () => void;
  private _attachmentsClientPromise: Promise<ConversationsClient['attachments']> | null = null;
  private _submissionSequence = 0;
  private _historyRefreshRequested = false;
  private _historyRefreshTask: Promise<void> | null = null;
  private _historyEpoch = 0;
  private _disposed = false;
  private _sendingQueuedPromptNow = false;
  private _attachmentRecovery: Scope | null = null;
  private _attachedHostGeneration: number | undefined;
  private _bootstrapFailed = false;
  private _knownEmptyFromCache = false;
  private _cachedTranscriptStale = false;
  private readonly _chatStateCache?: AcpChatStateCache;

  constructor(
    readonly conversationId: string,
    readonly projectId: string,
    readonly taskId: string,
    readonly hostAccess?: ProjectHostAccess,
    options?: { chatStateCache?: AcpChatStateCache }
  ) {
    const conversation = conversationRegistry.get(taskId)?.conversations.get(conversationId)?.data;
    this._chatStateCache = options?.chatStateCache;
    this.chatContext = getSharedChatContext();
    this._scope = createScope({ label: `acp-chat:${conversationId}` });
    const expectedSessionId = conversation ? (conversation.sessionId ?? null) : undefined;
    const retained = this._chatStateCache?.takeEntry(
      conversationId,
      expectedSessionId,
      conversation?.lastInteractedAt
    );
    const retainedChatState = retained?.state;
    if (retained?.stale) {
      this._cachedTranscriptStale = true;
    }
    let knownEmpty =
      retainedChatState === undefined &&
      (this._chatStateCache?.isKnownEmpty(
        conversationId,
        expectedSessionId,
        conversation?.lastInteractedAt
      ) ??
        false);
    this.chatState =
      retainedChatState ??
      getChatUiRuntime().createChatState(this.chatContext, {
        uri: conversationId,
      });
    // Consume an already-resolved hover/pointerdown prefetch synchronously so
    // cached turns (or verified-empty state) are present on frame 0 before mount.
    if (retainedChatState === undefined && !knownEmpty) {
      const prefetched = consumeResolvedPrefetchedAcpHistory(conversationId, expectedSessionId);
      if (prefetched) {
        const stale = isCachedSnapshotStale(prefetched, conversation?.lastInteractedAt);
        if (prefetched.turns.length === 0) {
          if (stale) {
            this._cachedTranscriptStale = true;
          } else {
            knownEmpty = true;
          }
        } else if (this.chatState.transcript?.seedCachedTurns) {
          this.chatState.transcript.seedCachedTurns(prefetched.turns);
          if (stale) {
            this._cachedTranscriptStale = true;
          }
        }
      }
    }
    this._knownEmptyFromCache = knownEmpty;
    const hasRetainedTurns = (this.chatState.transcript?.state?.displayTurns.length ?? 0) > 0;
    this.historyKnown =
      hasRetainedTurns ||
      knownEmpty ||
      (conversation !== undefined && !conversation.sessionId && !conversation.initialQueue?.length);
    if (hasRetainedTurns) {
      this._syncMessageCount();
    }
    this._draftSpace = getMementoClient().subject(conversationSubject({ conversationId }));
    this._draftHandle = this._draftSpace.handle(acpDraftMemento);
    registerConversationCommands(conversationId, this._commandNames);

    makeObservable(this, {
      session: observable.ref,
      historyLoading: observable,
      historyKnown: observable,
      loadError: observable,
      messageCount: observable,
      draftText: computed,
      draftAttachments: observable.shallow,
      unconfirmedPromptIds: observable.shallow,
      commands: computed,
      mcpServers: computed,
      permissionQueue: computed,
      queuedPrompts: computed,
      queuedPromptEdit: observable.ref,
      queuedPromptEditFailed: observable,
      savingQueuedPromptEdit: observable,
      usage: computed,
      affordances: computed,
      isEmpty: computed,
      submitPrompt: action,
      stop: action,
      providerOptions: computed,
      configuredOptions: computed,
      setOption: action,
      resolvePermission: action,
      setQueuedPromptEdit: action,
      editQueuedPrompt: action,
      deleteQueuedPrompt: action,
      reorderQueuedPrompts: action,
      sendQueuedPromptNow: action,
      setDraftText: action,
      addDraftAttachments: action,
      removeDraftAttachment: action,
      exportTranscript: action,
      retry: action,
    });
    this._scope.add(
      reaction(
        () => this.session?.config.current().options,
        (options) => {
          if (options !== undefined) this._lastProviderOptions.set(options);
        }
      )
    );
    this._disposeComposerSubscription = this.composerModel.subscribe(() => {
      runInAction(() => this._draftText.set(this.composerModel.getText()));
    });
    const initialHost = this.hostAccess?.state;
    this._attachedHostGeneration =
      initialHost?.kind === 'ready' ? initialHost.hostGeneration : undefined;
    this._disposeHostReaction = reaction(
      () => this.hostAccess?.state,
      (state) => {
        const kind = state?.kind;
        if (state?.kind === 'ready') {
          const changed = state.hostGeneration !== this._attachedHostGeneration;
          const session = this.session;
          if (session && (changed || !session.usable)) {
            this._recoverAttachment(session, state.hostGeneration, changed);
          }
        } else {
          void this._attachmentRecovery?.dispose();
          this._attachmentRecovery = null;
        }
        if (
          kind === 'ready' &&
          !this.session &&
          this._bootstrapped &&
          !this.historyLoading &&
          this.loadError?.kind === 'unavailable'
        ) {
          this.historyLoading = true;
          this.loadError = null;
          void this._runBootstrap();
        }
      }
    );
    const draftValue = () => ({
      version: '1' as const,
      text: this.draftText.slice(0, ACP_DRAFT_MAX_LENGTH),
      attachments: this.draftAttachments.map(({ ref }) => ({
        id: ref.id,
        mimeType: ref.mimeType,
        name: ref.name,
      })),
    });
    this._draftHandle.autoPersist(draftValue, this._scope);
    void this._draftSpace.ready.then(
      () => {
        runInAction(() => {
          if (this._disposed || this.draftText !== '' || this.draftAttachments.length > 0) return;
          const stored = this._draftHandle.value;
          this.composerModel.setText(stored.text);
          this.draftAttachments = stored.attachments.map((attachment) => ({
            ref: { type: 'attachment', ...attachment },
          }));
        });
        void this._rehydrateDraftAttachmentPreviews();
        if (this._disposed) return;
        this._scope.add(
          watchReturnedPrompts(() => this.session?.sessionState.current().returnedPrompts, {
            conversationId: this.conversationId,
            composer: this.composerModel,
            draftText: this._draftText,
            clearPendingIfReturned: (prompts) => {
              const pending = this.chatState.session.state.pendingPrompt;
              if (pending && prompts.some((p) => p.id === pending.id)) {
                this.chatState.session.setPendingPrompt(null);
                this._syncMessageCount();
              }
            },
            queuedEdit: {
              read: () => {
                const edit = this.queuedPromptEdit;
                return edit ? { id: edit.prompt.id, text: edit.text } : null;
              },
              clear: () => this.setQueuedPromptEdit(null),
            },
            attachmentIds: () => this.draftAttachments.map(({ ref }) => ref.id),
            addAttachments: (added) => this.addDraftAttachments(added.map((ref) => ({ ref }))),
            draft: this._draftHandle,
            draftValue,
            session: () => (this._disposed ? null : this.session),
            toast: { info: toast.info, error: (title, error) => this._toastError(title, error) },
          })
        );
      },
      (error: unknown) => getMementoClient().reportError(error)
    );
  }

  get commands(): CommandItem[] {
    return (this.session?.config.current().availableCommands ?? []).map((command) => ({
      id: command.name,
      name: command.name,
      description: command.description,
      behavior: 'insert',
    }));
  }

  get mcpServers(): SessionMcpServer[] {
    return this.session?.mcpServers.current() ?? [];
  }

  get permissionQueue(): PermissionQueueItem[] {
    return (this.session?.sessionState.current().pendingPermissions ?? []).map((request) => ({
      requestId: request.requestId,
      title: request.toolCall.title,
      options: request.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
    }));
  }

  get queuedPrompts(): ComposerQueuedPrompt[] {
    return this._queuedPromptModels().map((prompt) => ({
      id: prompt.id,
      text: prompt.text,
      hasAttachments: !!prompt.attachments?.length,
    }));
  }

  get usage(): {
    contextUsed: number;
    contextSize: number;
    cost?: { amount: number; currency: string } | null;
  } | null {
    return this.session?.usage.current() ?? null;
  }

  get affordances(): AgentAffordances {
    const state = this.session?.sessionState.current();
    const liveActionsEnabled = this.liveActionsEnabled;
    const isResuming = state?.lifecycle === 'starting' || state?.lifecycle === 'replaying';
    return {
      isWorking: state?.isGenerating ?? false,
      isBusy: state?.isGenerating ?? false,
      isResuming,
      hasPendingPermission: (state?.pendingPermissions.length ?? 0) > 0,
      canSubmit:
        liveActionsEnabled &&
        this.loadError?.kind !== 'session_not_found' &&
        (state?.canSubmit ?? false),
      canCancel: liveActionsEnabled && (state?.canCancel ?? false),
    };
  }

  get liveActionsEnabled(): boolean {
    return this.hostAccess?.liveAction.kind !== 'disabled' && (this.session?.usable ?? false);
  }

  get isEmpty(): boolean {
    return this.historyKnown && this.messageCount === 0;
  }

  bootstrap(): void {
    if (this._bootstrapped) return;
    this._bootstrapped = true;
    void this._runBootstrap();
  }

  retry(options: { mode?: AcpSessionStartMode } = {}): void {
    if (this._disposed) return;
    if (
      options.mode === 'fresh' &&
      (this.historyLoading || this.loadError?.kind !== 'session_not_found')
    )
      return;
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      void this.hostAccess.recover();
      return;
    }
    if (options.mode !== 'fresh' && this.session && !this._bootstrapFailed) {
      const state = this.hostAccess?.state;
      this._recoverAttachment(
        this.session,
        state?.kind === 'ready' ? state.hostGeneration : undefined
      );
      return;
    }
    if (this.historyLoading || !this.loadError) return;
    this._historyRefreshRequested = false;
    void this._attachmentRecovery?.dispose();
    this._attachmentRecovery = null;
    this.historyLoading = true;
    this.loadError = null;
    void this._runBootstrap(options.mode);
  }

  bindView(view: ChatView | null): void {
    this._view = view;
  }

  async uploadAttachment(input: AcpAttachmentUploadInput): Promise<AttachmentRef | null> {
    if (this.hostAccess?.liveAction.kind === 'disabled') return null;
    try {
      const client = await this._getAttachmentsClient();
      const result = await client.upload(
        { conversationId: this.conversationId },
        {
          name: input.name ?? 'attachment',
          mimeType: input.mimeType,
          size: input.size ?? input.data?.byteLength,
          source: input.source ?? singleChunk(input.data),
        }
      );
      if (!result.success) {
        this._toastError('Failed to upload attachment', result.error);
        return null;
      }
      return result.data;
    } catch (error) {
      this._toastError('Failed to upload attachment', error);
      return null;
    }
  }

  async downloadAttachment(id: string) {
    const client = await this._getAttachmentsClient();
    const result = await client.download({
      conversationId: this.conversationId,
      attachmentId: id,
    });
    if (!result.success) return result;
    return {
      success: true as const,
      data: {
        ref: result.data.meta,
        data: await result.data.bytes(),
      },
    };
  }

  async deleteAttachment(id: string): Promise<void> {
    try {
      const client = await this._getAttachmentsClient();
      const result = await client.delete({
        conversationId: this.conversationId,
        attachmentId: id,
      });
      if (!result.success) this._toastError('Failed to delete attachment', result.error);
    } catch (error) {
      this._toastError('Failed to delete attachment', error);
    }
  }

  submitPrompt(
    text: string,
    attachments: AcpPromptAttachment[] = [],
    hiddenContext?: string | Promise<string | undefined>,
    onAccepted?: () => void
  ): void {
    if (
      this.hostAccess?.liveAction.kind === 'disabled' ||
      this.loadError?.kind === 'session_not_found'
    )
      return;
    const promptAttachments = attachments.map((attachment) => attachment.ref);
    const submissionSequence = ++this._submissionSequence;
    const promptId = crypto.randomUUID();
    this._knownEmptyFromCache = false;
    this._chatStateCache?.clearKnownEmpty(this.conversationId);
    invalidatePrefetchedAcpHistory(this.conversationId);
    let optimisticId: string | undefined;
    this.composerModel.clear();
    this.draftAttachments = [];
    if (!this.affordances.isWorking) {
      optimisticId = promptId;
      this.chatState.session.setPendingPrompt({
        id: optimisticId,
        text,
        attachments: attachments.map(toPendingAttachment),
      });
      this._syncMessageCount();
      const pinMode = getChatUiRuntime().pinTopMode(optimisticId);
      this._view?.setScrollMode(pinMode);
      this.chatState.scroll.set(pinMode);
    }

    void this._submitPrompt(promptId, text, promptAttachments, hiddenContext).then((outcome) => {
      if (outcome === 'accepted') onAccepted?.();
      if (outcome !== 'rejected') return;
      runInAction(() => {
        if (this._disposed || submissionSequence !== this._submissionSequence) return;
        if (optimisticId && this.chatState.session.state.pendingPrompt?.id === optimisticId) {
          this.chatState.session.setPendingPrompt(null);
          this._syncMessageCount();
        }
        if (this.draftText !== '' || this.draftAttachments.length > 0) return;
        this.composerModel.setText(text);
        this.draftAttachments = attachments;
      });
    });
  }

  setDraftText(text: string): void {
    this.composerModel.setText(text);
  }

  addDraftAttachments(attachments: AcpPromptAttachment[]): void {
    if (attachments.length === 0) return;
    const existingIds = new Set(this.draftAttachments.map(({ ref }) => ref.id));
    const additions = attachments.filter(({ ref }) => !existingIds.has(ref.id));
    if (additions.length === 0) return;
    this.draftAttachments = [...this.draftAttachments, ...additions];
    if (additions.some((attachment) => !attachment.previewUrl)) {
      void this._rehydrateDraftAttachmentPreviews();
    }
  }

  removeDraftAttachment(id: string): void {
    if (!this.draftAttachments.some(({ ref }) => ref.id === id)) return;
    this.draftAttachments = this.draftAttachments.filter(({ ref }) => ref.id !== id);
    void this.deleteAttachment(id);
  }

  stop(): void {
    if (!this.liveActionsEnabled) return;
    void this.session
      ?.cancelTurn()
      .then((result) => {
        if (!result.success) this._toastError('Failed to stop', result.error);
      })
      .catch((error: unknown) => this._toastError('Failed to stop', error));
  }

  get providerOptions() {
    return this.session?.config.current().options ?? this._lastProviderOptions.get();
  }
  get configuredOptions() {
    const conversation = conversationRegistry
      .get(this.taskId)
      ?.conversations.get(this.conversationId)?.data;
    return this.session?.config.current().configuredOptions ?? conversation?.options ?? {};
  }

  get canSetOptions() {
    return this.liveActionsEnabled && this.session?.config.current().options !== undefined;
  }

  setOption(configId: string, value: string | boolean): void {
    if (!this.canSetOptions || !configId) return;
    void this.session
      ?.setOption(configId, value)
      .then((result) => {
        if (!result.success) {
          this._toastError('Failed to change setting', result.error);
          return;
        }
        if (result.data.reapplyFailures.length) {
          toast.warning('Setting saved, but some settings could not be restored', {
            description: result.data.reapplyFailures
              .map(({ configId, error }) => {
                const name =
                  this.providerOptions?.find((option) => option.id === configId)?.name ?? configId;
                const message =
                  error.type === 'set_config_failed' ? error.cause?.message : error.message;
                return message ? `${name}: ${message}` : name;
              })
              .join('\n'),
          });
        }
        if (result.data.preferenceSaveError !== undefined) {
          toast.warning(
            'Setting saved for this conversation, but could not be remembered for new conversations',
            { description: result.data.preferenceSaveError }
          );
        }
      })
      .catch((error: unknown) => this._toastError('Failed to change setting', error));
  }

  resolvePermission(optionId: string): void {
    if (!this.liveActionsEnabled) return;
    const request = this.permissionQueue[0];
    if (!request) return;
    void this.session?.resolvePermission(request.requestId, optionId);
  }

  setQueuedPromptEdit(edit: ComposerQueuedPromptEdit | null): void {
    if (edit && this.savingQueuedPromptEdit) return;
    this.queuedPromptEdit = edit;
    this.queuedPromptEditFailed = false;
  }

  async editQueuedPrompt(id: string, text: string): Promise<boolean> {
    if (this.savingQueuedPromptEdit) return false;
    const edit = this.queuedPromptEdit;
    this.queuedPromptEditFailed = false;
    this.savingQueuedPromptEdit = true;
    let saved = false;
    try {
      const session = this.session;
      if (!session || !this.liveActionsEnabled) throw new Error('Chat session is not ready');
      const existing = this._queuedPromptModels().find((prompt) => prompt.id === id);
      if (!existing) throw new Error('Prompt is no longer queued');
      const result = await session.editQueuedPrompt(id, {
        text,
        hiddenContext: existing.hiddenContext,
        attachments: existing.attachments,
      });
      if (result.success) {
        saved = true;
        return true;
      }
      // The editor owns its inline retry state. A hand-back can recover this edit
      // on either side of the RPC reply; don't leave a stale global error behind.
      if (!edit) this._toastError('Failed to edit queued prompt', result.error);
    } catch (error) {
      if (isUnsupportedQueueAction(error)) toast.info(error.message);
      else if (!edit) this._toastError('Failed to edit queued prompt', error);
    } finally {
      runInAction(() => {
        if (edit && this.queuedPromptEdit === edit) {
          if (saved) this.queuedPromptEdit = null;
          else this.queuedPromptEditFailed = true;
        }
        this.savingQueuedPromptEdit = false;
      });
    }
    return false;
  }

  deleteQueuedPrompt(id: string): void {
    if (!this.liveActionsEnabled) return;
    void this.session
      ?.deleteQueuedPrompt(id)
      .then((result) => {
        if (!result.success) this._toastError('Failed to delete queued prompt', result.error);
      })
      .catch((error: unknown) => this._toastError('Failed to delete queued prompt', error));
  }

  reorderQueuedPrompts(ids: string[]): void {
    if (!this.liveActionsEnabled) return;
    void this.session
      ?.changeQueuePromptOrder(ids)
      .then((result) => {
        if (!result.success) this._toastError('Failed to reorder queued prompts', result.error);
      })
      .catch((error: unknown) => this._toastError('Failed to reorder queued prompts', error));
  }

  sendQueuedPromptNow(id: string): void {
    if (this._sendingQueuedPromptNow) return;
    this._sendingQueuedPromptNow = true;
    void this._sendQueuedPromptNow(id)
      .catch((error: unknown) => {
        if (isUnsupportedQueueAction(error)) toast.info(error.message);
        else this._toastError('Failed to send queued prompt', error);
      })
      .finally(() => {
        this._sendingQueuedPromptNow = false;
      });
  }

  exportTranscript(kind: 'parsed' | 'raw'): void {
    void this._exportTranscript(kind);
  }

  dispose(): void {
    this._disposed = true;
    this._disposeHostReaction();
    unregisterConversationCommands(this.conversationId, this._commandNames);
    const currentSessionState = this.session?.sessionState.current();
    const wasWorking = Boolean(
      currentSessionState?.isGenerating ||
      currentSessionState?.agentTurnActive ||
      (currentSessionState?.queuedPrompts?.length ?? 0) > 0 ||
      (currentSessionState?.pendingPermissions?.length ?? 0) > 0 ||
      (currentSessionState?.backgroundAgentCount ?? 0) > 0 ||
      currentSessionState?.transcript?.activeTurn != null ||
      this.unconfirmedPromptIds.length > 0 ||
      this.chatState.session?.state?.pendingPrompt != null
    );
    const canPark =
      !wasWorking &&
      !this._cachedTranscriptStale &&
      !this.historyLoading &&
      !this._bootstrapFailed &&
      this.loadError === null;
    this._unsubs.splice(0).forEach((unsub) => unsub());
    this.session?.dispose();
    const conversation = conversationRegistry
      .get(this.taskId)
      ?.conversations.get(this.conversationId)?.data;
    if (this._chatStateCache && conversation && canPark) {
      const lastActivityMs = parseTimestampMs(conversation.lastInteractedAt);
      const parkedAt = lastActivityMs !== null ? Math.max(Date.now(), lastActivityMs) : Date.now();
      if ((this.chatState.transcript?.state?.displayTurns.length ?? 0) > 0) {
        this._chatStateCache.park(
          this.conversationId,
          this.chatState,
          conversation.sessionId ?? null,
          parkedAt
        );
      } else {
        if (this.historyKnown && this.messageCount === 0 && !this.loadError) {
          this._chatStateCache.markKnownEmpty(
            this.conversationId,
            conversation.sessionId ?? null,
            parkedAt
          );
        }
        this.chatState.dispose();
      }
    } else {
      this._chatStateCache?.evict(this.conversationId);
      invalidatePrefetchedAcpHistory(this.conversationId);
      this.chatState.dispose();
    }
    this._disposeComposerSubscription();
    this.composerModel.dispose();
    void this._scope
      .dispose()
      .then(() => this._draftSpace.release())
      .catch((error: unknown) => getMementoClient().reportError(error));
  }

  private async _runBootstrap(mode?: AcpSessionStartMode): Promise<void> {
    const epoch = ++this._historyEpoch;
    if (this._disposed) return;
    if (mode === 'fresh') {
      this._knownEmptyFromCache = false;
      this._cachedTranscriptStale = false;
      invalidatePrefetchedAcpHistory(this.conversationId);
      this._chatStateCache?.evict(this.conversationId);
    }
    const cachePromise: Promise<'turns' | 'stale-turns' | 'empty' | 'miss'> =
      mode === 'fresh' ? Promise.resolve('miss') : this._seedCachedHistory(epoch);
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      runInAction(() => {
        this.historyLoading = false;
        this.loadError = {
          kind: 'unavailable',
          message: 'Live chat is unavailable until Project access returns.',
        };
      });
      return;
    }
    const conversation = conversationRegistry
      .get(this.taskId)
      ?.conversations.get(this.conversationId)?.data;
    const providerId = conversation?.providerId;
    let clientSession: AcpLiveSession | null = null;
    try {
      const [attachedSession, seedResult] = await Promise.all([
        AcpLiveSession.create(this.conversationId),
        cachePromise,
      ]);
      clientSession = attachedSession;
      if (this._disposed || this._historyEpoch !== epoch) {
        attachedSession.dispose();
        return;
      }

      runInAction(() => {
        this.session?.dispose();
        this.session = attachedSession;
        this._subscribeLiveSession(attachedSession);
      });

      const initialState = attachedSession.sessionState.current();
      const hasInitialQueue =
        attachedSession.hasPendingInitialQueue ?? Boolean(conversation?.initialQueue?.length);
      const hasWarmTranscript =
        seedResult === 'turns' ||
        this.chatState.transcript.isCached ||
        this.chatState.transcript.state.displayTurns.length > 0;
      const isKnownEmpty =
        seedResult === 'empty' ||
        this._knownEmptyFromCache ||
        (attachedSession.unstarted && attachedSession.hasProviderSession);
      if (isKnownEmpty && !hasWarmTranscript) {
        this._knownEmptyFromCache = true;
      }
      const cacheIsStale = this._cachedTranscriptStale || seedResult === 'stale-turns';
      const canDeferStart =
        mode !== 'fresh' &&
        !hasInitialQueue &&
        !cacheIsStale &&
        initialState.suspended === true &&
        initialState.transcript === null &&
        (hasWarmTranscript || isKnownEmpty);

      if (canDeferStart) {
        runInAction(() => {
          this.historyKnown = true;
          this.historyLoading = false;
          this.loadError = null;
          this._bootstrapFailed = false;
          this._syncMessageCount();
        });
        void this._rehydrateDraftAttachmentPreviews();
        return;
      }

      let history: Awaited<ReturnType<AcpLiveSession['loadHistory']>> | null = null;
      if (
        mode !== 'fresh' &&
        !hasInitialQueue &&
        initialState.suspended === true &&
        initialState.transcript !== null
      ) {
        this._historyRefreshRequested = false;
        const suspendedHistory = await attachedSession.loadHistory(undefined, 100);
        if (this._disposed || this._historyEpoch !== epoch || this.session !== attachedSession)
          return;
        if (!suspendedHistory.success) throw new AcpStartError(suspendedHistory.error);
        if (suspendedHistory.data.kind === 'available') {
          history = suspendedHistory;
        }
      }

      if (!history) {
        const started = await attachedSession.startSession(mode);
        if (this._disposed || this._historyEpoch !== epoch || this.session !== attachedSession)
          return;
        if (!started.success) throw new AcpStartError(started.error);
        if (started.data.sessionId) {
          const entry = conversationRegistry
            .get(this.taskId)
            ?.conversations.get(this.conversationId);
          if (entry && entry.data.sessionId !== started.data.sessionId) {
            runInAction(() => {
              entry.data.sessionId = started.data.sessionId;
            });
          }
        }
        this._historyRefreshRequested = false;
        history = await attachedSession.loadHistory(undefined, 100);
        if (this._disposed || this._historyEpoch !== epoch || this.session !== attachedSession)
          return;
        if (!history.success) throw new AcpStartError(history.error);
      }
      if (history.data.kind === 'unavailable' && !this.historyKnown && this.messageCount === 0) {
        this._failBootstrap({
          kind: 'history_unavailable',
          message: 'Conversation history is unavailable. Retry loading this conversation.',
        });
        return;
      }

      if (this._disposed || this._historyEpoch !== epoch || this.session !== attachedSession)
        return;
      const resolvedHistory = history.data;
      runInAction(() => {
        const applied = this.chatState.transcript.applyPage(resolvedHistory);
        if (applied) {
          this._cachedTranscriptStale = false;
          this.historyKnown = true;
          this._knownEmptyFromCache =
            resolvedHistory.kind === 'available' && resolvedHistory.turns.length === 0;
        }
        this.historyLoading = false;
        this.loadError = null;
        this._bootstrapFailed = false;
        this._syncMessageCount();
      });
      if (this._historyRefreshRequested || this.chatState.transcript.needsHistory)
        this._requestHistoryRefresh();
      void this._rehydrateDraftAttachmentPreviews();
    } catch (error) {
      if (this._disposed || this._historyEpoch !== epoch) {
        if (clientSession && this.session !== clientSession) clientSession.dispose();
        return;
      }
      log.error('ACP chat bootstrap failed', {
        conversationId: this.conversationId,
        projectId: this.projectId,
        taskId: this.taskId,
        error,
      });
      if (clientSession && this.session !== clientSession) clientSession.dispose();
      this._failBootstrap(toLoadError(error));
      if (this.loadError?.kind === 'auth_required' && providerId) {
        void this._refreshAuthStatus(providerId);
      }
    }
  }

  private async _seedCachedHistory(
    epoch: number
  ): Promise<'turns' | 'stale-turns' | 'empty' | 'miss'> {
    if (this.chatState.transcript.state.displayTurns.length > 0) {
      return this._cachedTranscriptStale ? 'stale-turns' : 'turns';
    }
    if (this._knownEmptyFromCache) {
      return 'empty';
    }
    const conversation = conversationRegistry
      .get(this.taskId)
      ?.conversations.get(this.conversationId)?.data;
    const applySnapshot = (
      snapshot: Awaited<ReturnType<ConversationsClient['acp']['getCachedHistory']>>
    ): 'turns' | 'stale-turns' | 'empty' | 'miss' => {
      if (this._disposed || this._historyEpoch !== epoch || !snapshot) {
        return 'miss';
      }
      const stale = isCachedSnapshotStale(snapshot, conversation?.lastInteractedAt);
      if (snapshot.turns.length === 0) {
        if (stale) {
          this._cachedTranscriptStale = true;
          return 'miss';
        }
        runInAction(() => {
          this._knownEmptyFromCache = true;
          this.historyKnown = true;
          this._syncMessageCount();
        });
        return 'empty';
      }
      let seeded = false;
      runInAction(() => {
        seeded = this.chatState.transcript.seedCachedTurns(snapshot.turns);
        if (seeded) {
          this._knownEmptyFromCache = false;
          this.historyKnown = true;
          if (stale) {
            this._cachedTranscriptStale = true;
          }
          this._syncMessageCount();
        }
      });
      if (!seeded) return 'miss';
      return stale ? 'stale-turns' : 'turns';
    };

    try {
      const prefetched = consumePrefetchedAcpHistory(this.conversationId);
      if (prefetched?.kind === 'resolved') {
        return applySnapshot(prefetched.snapshot);
      }
      if (prefetched?.kind === 'pending') {
        return applySnapshot(await prefetched.promise);
      }
      const client = await getConversationsClient();
      if (typeof client.acp?.getCachedHistory !== 'function') return 'miss';
      return applySnapshot(
        await client.acp.getCachedHistory({ conversationId: this.conversationId })
      );
    } catch (error) {
      log.debug('Failed to read cached ACP transcript snapshot', {
        conversationId: this.conversationId,
        error,
      });
      return 'miss';
    }
  }

  private _failBootstrap(error: AcpLoadError): void {
    runInAction(() => {
      this._bootstrapFailed = true;
      this.historyLoading = false;
      this.loadError =
        this.hostAccess?.liveAction.kind === 'disabled'
          ? {
              kind: 'unavailable',
              message: 'Live chat is unavailable until Project access returns.',
            }
          : error;
    });
  }

  private _recoverAttachment(
    session: AcpLiveSession,
    generation: number | undefined,
    hostChanged = false
  ): void {
    this._historyEpoch++;
    void this._attachmentRecovery?.dispose();
    const scope = this._scope.child('attachment-recovery');
    this._attachmentRecovery = scope;
    void scope
      .run('reattach', async () => {
        let attempt = 0;
        while (!scope.signal.aborted && this.session === session) {
          try {
            await session.revalidate(scope.signal);
            if (scope.signal.aborted || this.session !== session || !session.usable) return;
            this._attachedHostGeneration = generation;
            // Reattachment alone cannot recover a failed history/bootstrap load.
            if (this._bootstrapFailed || (this._bootstrapped && this.historyLoading)) {
              runInAction(() => {
                this.historyLoading = true;
                this.loadError = null;
              });
              await this._runBootstrap();
            } else if (
              !hostChanged &&
              !this._cachedTranscriptStale &&
              this.loadError === null &&
              (this.chatState.transcript.isCached ||
                this.chatState.transcript.state.displayTurns.length > 0 ||
                this._knownEmptyFromCache ||
                (session.unstarted && session.hasProviderSession)) &&
              session.sessionState.current().suspended === true &&
              session.sessionState.current().transcript === null
            ) {
              return;
            } else {
              const started = await session.startSession();
              if (!started.success) throw new AcpStartError(started.error);
              if (scope.signal.aborted || this.session !== session) return;
              runInAction(() => {
                this.loadError = null;
                this._requestHistoryRefresh();
              });
            }
            return;
          } catch (error) {
            if (scope.signal.aborted || this.session !== session) return;
            const loadError = toLoadError(error);
            runInAction(() => {
              this.loadError = loadError;
            });
            if (error instanceof AcpStartError) return;
          }
          await systemClock.sleep(Math.min(1_000 * 2 ** attempt++, 15_000), {
            signal: scope.signal,
          });
        }
      })
      .exit.finally(() => {
        if (this._attachmentRecovery === scope) this._attachmentRecovery = null;
        void scope.dispose();
      });
  }

  private async _refreshAuthStatus(providerId: string): Promise<void> {
    try {
      const host = hostRefFromConnectionId(getProjectSshConnectionId(this.projectId));
      const client = await getAgentsClient();
      const result = await client.refreshAuthStatus({ host, providerId });
      if (!result.success) {
        log.warn('Failed to refresh agent auth status after ACP auth error', {
          providerId,
          error: result.error,
        });
      }
    } catch (error) {
      log.warn('Failed to refresh agent auth status after ACP auth error', {
        providerId,
        error,
      });
    }
  }

  private _queuedPromptModels(): QueuedPrompt[] {
    return this.session?.sessionState.current().queuedPrompts ?? [];
  }

  private async _submitPrompt(
    promptId: string,
    text: string,
    attachments: StoredPromptAttachment[],
    hiddenContext?: string | Promise<string | undefined>
  ): Promise<'accepted' | 'rejected' | 'unknown'> {
    if (this.hostAccess?.liveAction.kind === 'disabled') return 'rejected';
    const session = this.session;
    if (!session || !session.usable) {
      this._toastError('Failed to send message', new Error('ACP session is not connected'));
      return 'rejected';
    }

    let resolvedHiddenContext: string | undefined;
    try {
      resolvedHiddenContext = await hiddenContext;
    } catch (error) {
      log.warn('Failed to resolve issue context for ACP prompt', {
        conversationId: this.conversationId,
        error,
      });
    }

    try {
      const result = await session.sendPrompt(
        {
          text,
          ...(resolvedHiddenContext ? { hiddenContext: resolvedHiddenContext } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        },
        undefined,
        promptId
      );
      if (!result.success) {
        const missingSession = sessionNotFoundErrorSchema.safeParse(result.error);
        const authRequired = authRequiredErrorSchema.safeParse(result.error);
        if (missingSession.success) {
          runInAction(() => {
            this.loadError = toLoadError(new AcpStartError(missingSession.data));
          });
        } else if (authRequired.success) {
          runInAction(() => {
            this.loadError = toLoadError(new AcpStartError(authRequired.data));
          });
          const providerId = conversationRegistry
            .get(this.taskId)
            ?.conversations.get(this.conversationId)?.data.providerId;
          if (providerId) {
            void this._refreshAuthStatus(providerId);
          }
        }
        this._toastError('Failed to send message', result.error);
        return 'rejected';
      }
      return 'accepted';
    } catch (error) {
      if (error instanceof AcpPromptDeliveryUnknownError) {
        if (this._disposed) return 'unknown';
        runInAction(() => {
          this.unconfirmedPromptIds = [...this.unconfirmedPromptIds, error.promptId];
          this._syncMessageCount();
        });
        return 'unknown';
      }
      this._toastError('Failed to send message', error);
      return 'rejected';
    }
  }

  private async _sendQueuedPromptNow(id: string): Promise<void> {
    const session = this.session;
    const state = session?.sessionState.current();
    if (
      !session ||
      !this.liveActionsEnabled ||
      !state ||
      state.suspended ||
      state.lifecycle === 'closed' ||
      state.lifecycle === 'starting'
    ) {
      this._toastError('Failed to send queued prompt', new Error('Chat session is not ready'));
      return;
    }
    const { activeTurnId, canCancel, queuedPrompts } = state;
    if (!queuedPrompts.some((prompt) => prompt.id === id)) return;

    const ids = [
      id,
      ...queuedPrompts.map((prompt) => prompt.id).filter((promptId) => promptId !== id),
    ];
    const reorderResult = await session.changeQueuePromptOrder(ids);
    if (!reorderResult.success) {
      this._toastError('Failed to send queued prompt', reorderResult.error);
      return;
    }

    if (this._disposed) return;
    if (this.session !== session || !this.liveActionsEnabled) {
      this._toastError('Failed to send queued prompt', new Error('Chat session is not ready'));
      return;
    }
    if (!canCancel) return;
    const cancelResult = await session.cancelTurn(activeTurnId);
    if (!cancelResult.success) {
      this._toastError('Failed to send queued prompt', cancelResult.error);
    }
  }

  private async _exportTranscript(kind: 'parsed' | 'raw'): Promise<void> {
    const session = this.session;
    if (!session) {
      this._toastError('Failed to export transcript', new Error('Chat is not loaded.'));
      return;
    }

    try {
      let woke = false;
      if (session.sessionState.current().suspended) {
        const started = await session.startSession();
        if (!started.success) {
          this._toastError('Failed to export transcript', started.error);
          return;
        }
        if (this._disposed || this.session !== session) return;
        woke = true;
      }
      const runExport = () =>
        kind === 'raw' ? session.exportRawAcpLog() : session.exportTranscript();
      let result = await runExport();
      if (
        !result.success &&
        !woke &&
        typeof result.error === 'object' &&
        result.error !== null &&
        (result.error as { type?: unknown }).type === 'conversation_not_found'
      ) {
        // The session may have idle-suspended right after the renderer read its state;
        // wake once and retry the export transparently.
        const started = await session.startSession();
        if (!started.success) {
          this._toastError('Failed to export transcript', started.error);
          return;
        }
        if (this._disposed || this.session !== session) return;
        result = await runExport();
      }
      if (!result.success) {
        this._toastError('Failed to export transcript', result.error);
        return;
      }

      const label = kind === 'raw' ? 'raw ACP log' : 'parsed transcript';
      const suffix = kind === 'raw' ? 'acp-raw' : 'transcript';
      const saved = await (
        await getHostClient()
      ).saveTextFile({
        title: `Export ${label}`,
        defaultPath: `${this.conversationId}-${suffix}.json`,
        content: result.data,
      });
      if (!saved.success) {
        this._toastError('Failed to save transcript', new Error(saved.error));
        return;
      }
      if (!saved.path) return;
      toast(`Exported ${label}`);
    } catch (error) {
      this._toastError('Failed to export transcript', error);
    }
  }

  private _subscribeLiveSession(session: AcpLiveSession): void {
    this._unsubs.splice(0).forEach((unsub) => unsub());
    const disconnectChatSession = getChatUiRuntime().connectSession(
      this.chatState,
      {
        plan: asValueSource(session.plan),
        sessionState: asValueSource(session.sessionState),
      },
      {
        onTurnCommitted: () => this._requestHistoryRefresh(),
      }
    );
    this._syncMessageCount();
    this._unsubs.push(
      disconnectChatSession,
      this._bindTerminalOutputs(session),
      session.sessionState.onChange(() => runInAction(() => this._syncMessageCount()))
    );
  }

  private async _rehydrateDraftAttachmentPreviews(): Promise<void> {
    const pending = this.draftAttachments.filter((attachment) => !attachment.previewUrl);
    await Promise.all(
      pending.map(async (attachment) => {
        const previewUrl = await resolveDraftAttachmentDataUrl(
          this.conversationId,
          this,
          attachment.ref.id
        );
        runInAction(() => {
          if (this._disposed) return;
          const current = this.draftAttachments.find(({ ref }) => ref.id === attachment.ref.id);
          if (!current || current.previewUrl) return;
          if (previewUrl.kind === 'resolved') {
            this.draftAttachments = this.draftAttachments.map((candidate) =>
              candidate.ref.id === attachment.ref.id
                ? { ...candidate, previewUrl: previewUrl.dataUrl }
                : candidate
            );
          } else if (previewUrl.kind === 'not_found') {
            this.draftAttachments = this.draftAttachments.filter(
              ({ ref }) => ref.id !== attachment.ref.id
            );
          }
        });
      })
    );
  }

  private _getAttachmentsClient(): Promise<ConversationsClient['attachments']> {
    this._attachmentsClientPromise ??= getConversationsClient().then(
      (client) => client.attachments
    );
    return this._attachmentsClientPromise;
  }

  private _bindTerminalOutputs(session: AcpLiveSession): () => void {
    return bindSessionTerminalOutputs(session, (terminalId, snapshot) =>
      this.chatState.session.setTerminalOutput(terminalId, snapshot)
    );
  }

  private _requestHistoryRefresh(): void {
    this._historyRefreshRequested = true;
    if (this._historyRefreshTask || this.historyLoading) return;

    const task = Promise.resolve()
      .then(async () => {
        let attempt = 0;
        while (this._historyRefreshRequested && !this._disposed && !this.historyLoading) {
          this._historyRefreshRequested = false;
          if (await this._refreshHistory()) {
            attempt = 0;
          } else {
            // A newer head arrived during the read: catch up immediately. Backoff is
            // for unavailable/failed reads, not normal transcript progress.
            if (this._historyRefreshRequested) continue;
            if (attempt >= 5) {
              runInAction(() => {
                this.loadError = {
                  kind: 'history_unavailable',
                  message: 'Could not load conversation history. Retry loading it.',
                };
              });
              return;
            }
            this._historyRefreshRequested = true;
            await systemClock.sleep(Math.min(1_000 * 2 ** attempt++, 15_000), {
              signal: this._scope.signal,
            });
          }
        }
      })
      .catch((error: unknown) => {
        if (!this._disposed) getMementoClient().reportError(error);
      })
      .finally(() => {
        if (this._historyRefreshTask === task) this._historyRefreshTask = null;
        if (this._historyRefreshRequested && !this._disposed) this._requestHistoryRefresh();
      });
    this._historyRefreshTask = task;
  }

  private async _refreshHistory(): Promise<boolean> {
    const session = this.session;
    const epoch = this._historyEpoch;
    if (!session || !session.usable || this.hostAccess?.liveAction.kind === 'disabled') return true;

    try {
      const transcript = this.chatState.transcript;
      const oldestVisibleSeq = transcript.state.displayTurns[0]?.seq;
      let before: number | undefined;
      let revision: number | undefined;
      let generation: string | undefined;
      do {
        const history = await session.loadHistory(before, 100);
        if (this._disposed || this.session !== session || this._historyEpoch !== epoch) return true;
        if (!history.success) throw new AcpStartError(history.error);
        if (history.data.kind === 'unavailable') return !transcript.needsHistory;
        const position = history.data.position;
        // A change between pages requires another pass over the loaded range, including
        // its latest page. A newer old-page response alone cannot prove we caught up.
        if (
          before !== undefined &&
          (position.historyRevision !== revision || position.generation !== generation)
        )
          return false;
        revision = position.historyRevision;
        generation = position.generation;
        let applied = false;
        runInAction(() => {
          applied = transcript.applyPage(history.data);
          if (!applied) return;
          this.historyKnown = true;
          this._knownEmptyFromCache =
            history.data.kind === 'available' &&
            history.data.turns.length === 0 &&
            transcript.state.displayTurns.length === 0;
          this.loadError = null;
          this._bootstrapFailed = false;
          this._syncMessageCount();
        });
        if (!applied) return false;
        const cursor = history.data.nextCursor;
        if (cursor === null || oldestVisibleSeq === undefined || cursor <= oldestVisibleSeq) break;
        if (before !== undefined && cursor >= before) return false;
        before = cursor;
      } while (!this._disposed);
      return !transcript.needsHistory;
    } catch (error) {
      if (this._disposed || this.session !== session || this._historyEpoch !== epoch) return true;
      log.warn('Failed to refresh ACP history', {
        conversationId: this.conversationId,
        error,
      });
      if (error instanceof AcpStartError) {
        this._historyRefreshRequested = false;
        runInAction(() => {
          this.loadError = toLoadError(error);
        });
        return true;
      }
      return false;
    }
  }

  private _syncMessageCount(): void {
    const state = this.chatState.transcript.state;
    if (this.unconfirmedPromptIds.length > 0 && this.session) {
      const accepted = new Set(
        this.session.sessionState.current().queuedPrompts.map((prompt) => prompt.id)
      );
      const active = state.activeTurnSnapshot;
      for (const turn of [...state.displayTurns, ...(active ? [active] : [])]) {
        for (const item of turn.items) {
          if (item.kind === 'message' && item.promptId) accepted.add(item.promptId);
        }
      }
      this.unconfirmedPromptIds = this.unconfirmedPromptIds.filter((id) => !accepted.has(id));
    }
    const committedCount = state.displayTurns.reduce((count, turn) => count + turn.items.length, 0);
    const activeCount = state.activeTurnSnapshot?.items.length ?? 0;
    const pendingPromptCount = this.chatState.session.state.pendingPrompt ? 1 : 0;
    this.messageCount = committedCount + activeCount + pendingPromptCount;
  }

  /**
   * Queued prompts the agent exited without getting come back into the composer, after what is
   * there. Once the draft is saved they are removed from the runtime, which holds them only in
   * memory. A text already in the draft is not added again (a reload between the two steps).
   */
  private _toastError(title: string, error: unknown): void {
    // Wire errors (e.g. a failed restore when sending) are plain objects with a message.
    const message =
      error && typeof error === 'object' && 'message' in error ? error.message : undefined;
    toast.error(title, { description: typeof message === 'string' ? message : undefined });
  }
}

function isUnsupportedQueueAction(error: unknown): error is WireError {
  return (
    error instanceof WireError &&
    error.code === 'CONTRACT_MISMATCH' &&
    error.delivery === 'not-sent'
  );
}

function toPendingAttachment(attachment: AcpPromptAttachment): ChatImageAttachment {
  return {
    id: attachment.ref.id,
    name: attachment.ref.name ?? 'image',
    dataUrl: attachment.previewUrl,
  };
}

type DraftAttachmentPreviewResult =
  | { kind: 'resolved'; dataUrl: string }
  | { kind: 'not_found' }
  | { kind: 'unavailable' };

async function resolveDraftAttachmentDataUrl(
  conversationId: string,
  store: AcpChatStore,
  attachmentId: string
): Promise<DraftAttachmentPreviewResult> {
  const cacheKey = `${conversationId}:${attachmentId}`;
  const cached = draftAttachmentDataUrlCache.get(cacheKey);
  if (cached) return { kind: 'resolved', dataUrl: cached };
  try {
    const result = await store.downloadAttachment(attachmentId);
    if (!result.success) {
      return result.error.type === 'attachment-not-found'
        ? { kind: 'not_found' }
        : { kind: 'unavailable' };
    }
    const dataUrl = `data:${result.data.ref.mimeType};base64,${bytesToBase64(result.data.data)}`;
    draftAttachmentDataUrlCache.set(cacheKey, dataUrl);
    return { kind: 'resolved', dataUrl };
  } catch {
    return { kind: 'unavailable' };
  }
}

async function* singleChunk(data: Uint8Array): AsyncIterable<Uint8Array> {
  yield data;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

const SQLITE_UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const normalized = SQLITE_UTC_TIMESTAMP_RE.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function isCachedSnapshotStale(
  snapshot: { updatedAt: number; stale?: boolean },
  lastInteractedAt: string | null | undefined
): boolean {
  if (snapshot.stale === true) return true;
  const lastActivityMs = parseTimestampMs(lastInteractedAt);
  return lastActivityMs !== null && lastActivityMs > snapshot.updatedAt;
}

function toLoadError(error: unknown): AcpLoadError {
  const message = error instanceof Error ? error.message : 'Failed to load chat.';
  if (error instanceof AcpStartError && error.errorType === 'auth_required') {
    return { kind: 'auth_required', message };
  }
  if (error instanceof AcpStartError && error.errorType === 'session_not_found') {
    return { kind: 'session_not_found', message };
  }
  return { kind: 'generic', message };
}

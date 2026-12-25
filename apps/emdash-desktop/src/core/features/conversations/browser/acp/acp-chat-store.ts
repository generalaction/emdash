import type { ChatContext, ChatImageAttachment, ChatState, ChatView } from '@emdash/chat-ui';
import {
  appendReturnedPrompts,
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
import {
  AcpLiveSession,
  AcpPromptDeliveryUnknownError,
  AcpStartError,
  asValueSource,
} from './acp-live-session';
import { bindSessionTerminalOutputs } from './acp-terminal-output-binding';
import { ClosedQueue } from './closed-queue';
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

/** A prompt whose send got no reply, so it may or may not have reached the agent. */
type UnconfirmedPrompt = {
  id: string;
  text: string;
  attachments: AcpPromptAttachment[];
  /** Messages with this text in the transcript that cannot be this prompt. */
  sameTextBefore: number;
  /** Prompt ids in the transcript when it was sent. */
  idsBefore: ReadonlySet<string | undefined>;
  /** The session was reattached since the send, so its queue and history show what arrived. */
  reattached: boolean;
};

/** The open chat of each conversation. */
const openStores = new Map<string, AcpChatStore>();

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
  get draftExceedsSaveLimit(): boolean {
    return this._uncutDraft.text.length > ACP_DRAFT_MAX_LENGTH;
  }
  draftAttachments: AcpPromptAttachment[] = [];
  private _unconfirmedPrompts = observable.box<readonly UnconfirmedPrompt[]>([], { deep: false });
  get unconfirmedPromptIds(): string[] {
    return this._unconfirmedPrompts.get().map(({ id }) => id);
  }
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
  private _returnEdit?: { id: string; text: string };

  constructor(
    readonly conversationId: string,
    readonly projectId: string,
    readonly taskId: string,
    readonly hostAccess?: ProjectHostAccess
  ) {
    openStores.set(conversationId, this);
    const manager = conversationRegistry.get(taskId);
    const conversation = manager?.conversations.get(conversationId)?.data;
    const handoff = manager?.pendingAcpReturns?.get(conversationId);
    handoff?.dispose?.();
    manager?.pendingAcpReturns?.delete(conversationId);
    this._returnEdit = handoff?.edit;
    this.historyKnown = conversation !== undefined && !conversation.sessionId;
    this.chatContext = getSharedChatContext();
    this._scope = createScope({ label: `acp-chat:${conversationId}` });
    this.chatState = getChatUiRuntime().createChatState(this.chatContext, {
      uri: conversationId,
    });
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
      draftExceedsSaveLimit: computed,
      draftAttachments: observable.shallow,
      unconfirmedPromptIds: computed,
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
          if (session && (changed || !session.usable || this.unconfirmedPromptIds.length > 0)) {
            this._recoverAttachment(session, state.hostGeneration);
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
    const draftValue = () => cutDraft(this._uncutDraft);
    const restore = (stored: AcpDraftState) =>
      runInAction(() => {
        this.composerModel.setText(stored.text);
        this.draftAttachments = stored.attachments.map((attachment) => ({
          ref: { type: 'attachment', ...attachment },
        }));
      });
    // If a write is posted, expose the prior text for immediate typing. Once removal
    // starts we need the complete draft as some returns may already be gone.
    const seed = handoff?.seed;
    if (seed) restore(seed);
    this._draftHandle.autoPersist(draftValue, this._scope);
    const ready = seed
      ? Promise.all([this._draftSpace.ready, handoff?.pending])
      : this._draftSpace.ready;
    void ready.then(
      () => {
        if (
          !seed &&
          !this._disposed &&
          this.draftText === '' &&
          !this.draftAttachments.length &&
          !this.unconfirmedPromptIds.length
        ) {
          restore(this._draftHandle.value);
        }
        void this._rehydrateDraftAttachmentPreviews();
        if (this._disposed) return;
        this._scope.add(
          watchReturnedPrompts(() => this.session?.sessionState.current().returnedPrompts, {
            conversationId: this.conversationId,
            composer: this.composerModel,
            restoredIds: handoff?.restoredIds,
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
                return edit ? { id: edit.prompt.id, text: edit.text } : (this._returnEdit ?? null);
              },
              clear: () => this.setQueuedPromptEdit(null),
            },
            attachmentIds: () => this.draftAttachments.map(({ ref }) => ref.id),
            addAttachments: (added) => this.addDraftAttachments(added.map((ref) => ({ ref }))),
            draft: this._draftHandle,
            draftValue,
            draftExceedsSaveLimit: () => this.draftExceedsSaveLimit,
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
    const submissionSequence = ++this._submissionSequence;
    const promptId = crypto.randomUUID();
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

    void this._submitPrompt(promptId, text, attachments, hiddenContext).then((outcome) => {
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
    const title = 'Failed to answer the permission request';
    void this.session
      ?.resolvePermission(request.requestId, optionId)
      .then((result) => {
        if (!result.success) this._toastError(title, result.error);
      })
      .catch((error: unknown) => this._toastError(title, error));
  }

  setQueuedPromptEdit(edit: ComposerQueuedPromptEdit | null): void {
    if (edit && this.savingQueuedPromptEdit) return;
    this._returnEdit = undefined;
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

  /**
   * The draft to save: the composer, then the prompts not known to have arrived. The composer does
   * not show those yet, but closing the chat or quitting must not lose them.
   */
  private get _uncutDraft(): AcpDraftState {
    const composer: AcpDraftState = {
      version: '1',
      text: this.draftText,
      attachments: this.draftAttachments.map(toDraftAttachment),
    };
    return withPrompts(composer, this._unconfirmedPrompts.get());
  }

  rememberQueuedPrompts(): void {
    const state = this.session?.sessionState.current();
    if (!state || state.returnedPrompts?.length || !this._draftSpace.isHydrated) return;
    const manager = conversationRegistry.get(this.taskId);
    const member = manager?.conversations.get(this.conversationId)?.data;
    const generation = manager?.localAcpGeneration;
    if (
      !manager ||
      !member ||
      member.taskId !== this.taskId ||
      member.projectId !== this.projectId ||
      generation === undefined ||
      this._attachedHostGeneration !== generation ||
      manager.hostAccess !== this.hostAccess
    )
      return;
    // A reset can remove the saved row while the closing editor still shows it.
    if (!this._draftHandle.hasStoredValue && (this.draftText || this.draftAttachments.length))
      return;
    const ids = new Set(state.queuedPrompts.map((p) => p.id));
    // The head can already be in flight at expiry. Keep only its ID from the same
    // snapshot. Core still decides whether that prompt was actually refused.
    const last = state.transcript?.activeTurn?.items.at(-1);
    if (last?.kind === 'message' && last.role === 'user' && last.promptId) ids.add(last.promptId);
    if (!ids.size) return;
    const edit = this.queuedPromptEdit;
    const previous = manager.pendingAcpReturns.get(this.conversationId);
    previous?.dispose?.();
    manager.pendingAcpReturns.set(
      this.conversationId,
      new ClosedQueue(
        ids,
        generation,
        this._draftHandle.hasStoredValue ? this._uncutDraft : null,
        edit && ids.has(edit.prompt.id) ? { id: edit.prompt.id, text: edit.text } : undefined
      )
    );
  }

  dispose(): void {
    this._disposed = true;
    if (openStores.get(this.conversationId) === this) openStores.delete(this.conversationId);
    this._disposeHostReaction();
    unregisterConversationCommands(this.conversationId, this._commandNames);
    this._unsubs.splice(0).forEach((unsub) => unsub());
    this.session?.dispose();
    this.chatState.dispose();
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
    const providerId = conversationRegistry.get(this.taskId)?.conversations.get(this.conversationId)
      ?.data.providerId;
    // Read before attaching: if the host changes meanwhile, the session belongs to the older one.
    const host = this.hostAccess?.state;
    let clientSession: AcpLiveSession | null = null;
    try {
      const attachedSession = await AcpLiveSession.create(this.conversationId);
      clientSession = attachedSession;
      if (this._disposed || this._historyEpoch !== epoch) {
        attachedSession.dispose();
        return;
      }

      runInAction(() => {
        this.session?.dispose();
        this.session = attachedSession;
        if (host?.kind === 'ready') this._attachedHostGeneration = host.hostGeneration;
        this._markUnconfirmedReattached();
        const edit = this._returnEdit;
        if (edit) {
          const prompt = this.queuedPrompts.find((p) => p.id === edit.id);
          if (prompt) this.setQueuedPromptEdit({ prompt, text: edit.text });
          else if (
            !attachedSession.sessionState.current().returnedPrompts?.some((p) => p.id === edit.id)
          )
            this._returnEdit = undefined;
        }
        this._subscribeLiveSession(attachedSession);
      });

      const started = await attachedSession.startSession(mode);
      if (this._disposed || this._historyEpoch !== epoch || this.session !== attachedSession)
        return;
      if (!started.success) throw new AcpStartError(started.error);
      const history = await attachedSession.loadHistory(undefined, 100);
      if (this._disposed || this._historyEpoch !== epoch || this.session !== attachedSession)
        return;
      if (!history.success) throw new AcpStartError(history.error);
      if (history.data.kind === 'unavailable' && !this.historyKnown && this.messageCount === 0) {
        this._failBootstrap({
          kind: 'history_unavailable',
          message: 'Conversation history is unavailable. Retry loading this conversation.',
        });
        return;
      }

      if (this._disposed || this._historyEpoch !== epoch || this.session !== attachedSession)
        return;
      runInAction(() => {
        const applied = this.chatState.transcript.applyPage(history.data);
        if (applied) this.historyKnown = true;
        this.historyLoading = false;
        this.loadError = null;
        this._bootstrapFailed = false;
        this._syncMessageCount();
      });
      // The refresh also settles prompts whose delivery is unknown.
      if (
        this._historyRefreshRequested ||
        this.chatState.transcript.needsHistory ||
        this.unconfirmedPromptIds.length > 0
      )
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

  private _recoverAttachment(session: AcpLiveSession, generation: number | undefined): void {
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
            } else {
              const started = await session.startSession();
              if (!started.success) throw new AcpStartError(started.error);
              if (scope.signal.aborted || this.session !== session) return;
              runInAction(() => {
                this.loadError = null;
                this._markUnconfirmedReattached();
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
            if (error instanceof AcpStartError) {
              // Recovery replaced the first load, which can no longer end it itself.
              if (this._bootstrapped && this.historyLoading) this._failBootstrap(loadError);
              return;
            }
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
    attachments: AcpPromptAttachment[],
    hiddenContext?: string | Promise<string | undefined>
  ): Promise<'accepted' | 'rejected' | 'unknown'> {
    if (this.hostAccess?.liveAction.kind === 'disabled') return 'rejected';
    const session = this.session;
    if (!session || !session.usable) {
      this._toastError('Failed to send message', new Error('ACP session is not connected'));
      return 'rejected';
    }

    const messagesBefore = this._userMessages();
    const sameTextBefore = messagesBefore.filter((message) => hasText(message, text)).length;
    const idsBefore = new Set(messagesBefore.map((message) => message.promptId));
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
          ...(attachments.length > 0 ? { attachments: attachments.map(({ ref }) => ref) } : {}),
        },
        undefined,
        promptId
      );
      if (!result.success) {
        const missingSession = sessionNotFoundErrorSchema.safeParse(result.error);
        if (missingSession.success) {
          runInAction(() => {
            this.loadError = toLoadError(new AcpStartError(missingSession.data));
          });
        }
        this._toastError('Failed to send message', result.error);
        return 'rejected';
      }
      return 'accepted';
    } catch (error) {
      if (error instanceof AcpPromptDeliveryUnknownError) {
        const prompt: UnconfirmedPrompt = {
          id: error.promptId,
          text,
          attachments,
          sameTextBefore,
          idsBefore,
          reattached: false,
        };
        // Closed during the send: hand it to the reopened chat, or else to the saved draft.
        const store = this._disposed ? openStores.get(this.conversationId) : this;
        if (store) store._trackUnconfirmed(prompt);
        else void addToSavedDraft(this.conversationId, prompt);
        return 'unknown';
      }
      this._toastError('Failed to send message', error);
      return 'rejected';
    }
  }

  private _trackUnconfirmed(prompt: UnconfirmedPrompt): void {
    runInAction(() => {
      this._unconfirmedPrompts.set([...this._unconfirmedPrompts.get(), prompt]);
      this._syncMessageCount();
    });
    // Reattach to learn whether it arrived. While the host is away, its return does this.
    const host = this.hostAccess?.state;
    if (this.unconfirmedPromptIds.length > 0 && this.session && host?.kind !== 'degraded') {
      this._recoverAttachment(
        this.session,
        host?.kind === 'ready' ? host.hostGeneration : undefined
      );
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
      const result =
        kind === 'raw' ? await session.exportRawAcpLog() : await session.exportTranscript();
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
      if (transcript.needsHistory) return false;
      return await this._restoreLostPrompts(session, epoch);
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
    const unconfirmed = this._unconfirmedPrompts.get();
    if (unconfirmed.length > 0 && this.session) {
      const { queuedPrompts, returnedPrompts = [] } = this.session.sessionState.current();
      const messages = this._userMessages();
      const accepted = new Set([
        ...[...queuedPrompts, ...returnedPrompts].map((prompt) => prompt.id),
        ...messages.map((message) => message.promptId),
      ]);
      // A transcript the provider replayed has no prompt ids: there, one more message with the
      // same text is the prompt. Each such message stands for one prompt only.
      const matched: UnconfirmedPrompt[] = [];
      const remaining: UnconfirmedPrompt[] = [];
      for (const prompt of unconfirmed) {
        if (accepted.has(prompt.id)) continue;
        const sameTextBefore =
          prompt.sameTextBefore + matched.filter((other) => hasText(other, prompt.text)).length;
        const sameText = messages.filter(
          (message) =>
            hasText(message, prompt.text) &&
            // A new message with an id is known to be another prompt.
            (!message.promptId || prompt.idsBefore.has(message.promptId))
        ).length;
        if (sameText > sameTextBefore) matched.push(prompt);
        else remaining.push({ ...prompt, sameTextBefore });
      }
      if (remaining.length < unconfirmed.length) this._unconfirmedPrompts.set(remaining);
    }
    const committedCount = state.displayTurns.reduce((count, turn) => count + turn.items.length, 0);
    const activeCount = state.activeTurnSnapshot?.items.length ?? 0;
    const pendingPromptCount = this.chatState.session.state.pendingPrompt ? 1 : 0;
    this.messageCount = committedCount + activeCount + pendingPromptCount;
  }

  private _userMessages(): Array<{ text: string; promptId?: string }> {
    const { displayTurns, activeTurnSnapshot } = this.chatState.transcript.state;
    return [...displayTurns, ...(activeTurnSnapshot ? [activeTurnSnapshot] : [])].flatMap((turn) =>
      turn.items.flatMap((item) => (item.kind === 'message' && item.role === 'user' ? [item] : []))
    );
  }

  private _markUnconfirmedReattached(): void {
    const unconfirmed = this._unconfirmedPrompts.get();
    if (unconfirmed.length === 0) return;
    this._unconfirmedPrompts.set(unconfirmed.map((prompt) => ({ ...prompt, reattached: true })));
  }

  /**
   * Call with history just loaded. Prompts still unconfirmed after a reattach go back into the
   * composer, after what is there. The host may have accepted one since it answered the history
   * read, so its state is read again first, with nothing awaited between that check and restoring.
   * Returns false if history moved on meanwhile and must be loaded again.
   */
  private async _restoreLostPrompts(session: AcpLiveSession, epoch: number): Promise<boolean> {
    if (!this._unconfirmedPrompts.get().some((prompt) => prompt.reattached)) return true;
    await session.refreshState();
    if (this._disposed || this.session !== session || this._historyEpoch !== epoch) return true;
    if (this._historyRefreshRequested || this.chatState.transcript.needsHistory) return false;
    runInAction(() => {
      this._syncMessageCount();
      this._returnLostPrompts();
    });
    return true;
  }

  private _returnLostPrompts(): void {
    const unconfirmed = this._unconfirmedPrompts.get();
    const lost = unconfirmed.filter((prompt) => prompt.reattached);
    if (lost.length === 0) return;
    this._unconfirmedPrompts.set(unconfirmed.filter((prompt) => !prompt.reattached));
    const text = appendPrompts(this.draftText, lost);
    if (text !== this.draftText) this.composerModel.setText(text);
    this.addDraftAttachments(lost.flatMap((prompt) => prompt.attachments));
    const pending = this.chatState.session.state.pendingPrompt;
    if (pending && lost.some(({ id }) => id === pending.id)) {
      this.chatState.session.setPendingPrompt(null);
      this._syncMessageCount();
    }
    const single = lost.length === 1;
    toast.info(`Your ${single ? 'message was' : 'messages were'} not delivered`, {
      description: `${single ? 'It is' : 'They are'} back in the message box.`,
    });
  }

  private _toastError(title: string, error: unknown): void {
    // Wire errors (e.g. a failed restore when sending) are plain objects with a message.
    const message =
      error && typeof error === 'object' && 'message' in error ? error.message : undefined;
    toast.error(title, { description: typeof message === 'string' ? message : undefined });
  }
}

function toDraftAttachment({ ref }: AcpPromptAttachment): AcpDraftState['attachments'][number] {
  return { id: ref.id, mimeType: ref.mimeType, name: ref.name };
}

function appendPrompts(text: string, prompts: readonly UnconfirmedPrompt[]): string {
  return appendReturnedPrompts(
    { text, attachmentIds: [] },
    prompts.map((prompt) => ({ id: prompt.id, text: prompt.text, createdAt: 0, updatedAt: 0 }))
  ).text;
}

function withPrompts(draft: AcpDraftState, prompts: readonly UnconfirmedPrompt[]): AcpDraftState {
  if (prompts.length === 0) return draft;
  const attachments = new Map(
    [...draft.attachments, ...prompts.flatMap((p) => p.attachments.map(toDraftAttachment))].map(
      (attachment) => [attachment.id, attachment]
    )
  );
  return {
    ...draft,
    text: appendPrompts(draft.text, prompts),
    attachments: [...attachments.values()],
  };
}

function cutDraft(draft: AcpDraftState): AcpDraftState {
  return { ...draft, text: draft.text.slice(0, ACP_DRAFT_MAX_LENGTH) };
}

async function addToSavedDraft(conversationId: string, prompt: UnconfirmedPrompt): Promise<void> {
  const client = getMementoClient();
  try {
    const draft = client.createPersistentHandle(
      conversationSubject({ conversationId }),
      acpDraftMemento
    );
    try {
      await draft.ready;
      draft.update(cutDraft(withPrompts(draft.value, [prompt])));
    } finally {
      await draft.dispose();
    }
  } catch (error) {
    client.reportError(error);
  }
}

function hasText(message: { text: string }, text: string): boolean {
  return message.text.trim() === text.trim();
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

import type { Lease, Result, Serializable } from '@emdash/shared';
import { ok, toSerializedError } from '@emdash/shared';
import { createLifecycleCell, type LifecycleCell, type Scope } from '@emdash/shared/concurrency';
import {
  runWithTimeout,
  systemClock,
  type Clock,
  type RunWithTimeoutOptions,
} from '@emdash/shared/scheduling';
import { acpErr, type AcpSessionStartMode, type QueuedPrompt } from '#runtimes/acp/api';
import type { AgentTerminalManager } from '#runtimes/acp/node/agent-ports/terminal-manager';
import { OPTION_TIMEOUT_MS, type SessionConfigCatalog } from '#runtimes/acp/node/session/cell';
import {
  closedSessionState,
  emptyRetainedPresentation,
  persistedPresentation,
  retainedConfig,
  suspendedSessionState,
  type ActivationSnapshot,
  type RetainedPresentation,
  type SessionLiveModels,
} from '#runtimes/acp/node/state/live-models';
import type { SessionIntentUpdate } from '#services/session-lifecycle/api';
import { acpConnectionCacheKey } from '../connection/source';
import type { ActivationStartError, SessionRecord } from './conversation-types';
import { persistedHeldPrompts } from './session-intent-schemas';
import type { SessionsListProjector } from './sessions-list-projector';
import type { AcpStartInput } from './types';

const PROMPTS_WRITE_ATTEMPTS = 3;

export type ConversationHandleState =
  | 'closed'
  | 'suspended'
  | 'materializing'
  | 'active'
  | 'stopping'
  | 'killed';

export interface ConversationHandleDeps {
  projection: SessionLiveModels;
  releaseProjection(): void;
  listProjector: SessionsListProjector;
  terminals: Pick<AgentTerminalManager, 'listByConversation'>;
  /**
   * Re-persists the intent from `intentPayload()`. With `suspendedCause` the same write keeps
   * the intent suspended: pass it whenever this handle no longer owns a live session, or the next
   * boot would try to resume a conversation that is only retained. Resolves with the write outcome
   * so state that must not be lost can be retried.
   */
  saveIntent(suspendedCause?: string): Promise<Result<void, { message: string }>>;
  /** Reports a held-prompts write that still failed after its retries. */
  onHeldPromptsPersistError?(error: unknown): void;
  persistIntent(
    prepare: () => SessionIntentUpdate | null
  ): Promise<Result<void, { message: string }>>;
  materialize(scope: Scope): Promise<Result<SessionRecord, ActivationStartError>>;
  interruptRecord(record: SessionRecord): void | Promise<void>;
  onActivated(record: SessionRecord): void;
  activationDrainTimeoutMs: number;
  onLeaseDrainTimeout(event: { leaseCount: number; timeoutMs: number }): void;
  onActivationObserverError(error: unknown): void;
  now(): number;
  clock?: Clock;
  isConnectionCurrent?(record: SessionRecord): boolean;
}

export class ConversationHandle {
  readonly conversationId: string;
  private stateValue: ConversationHandleState = 'closed';
  private epochValue = 0;
  private recordValue: SessionRecord | null = null;
  private materializationAbort: AbortController | null = null;
  private projectionReleased = false;
  private disposedValue = false;
  private evictionPromiseValue: Promise<void> | null = null;
  private retainedValue: RetainedPresentation;
  private activationWasUntouched = false;
  private finalHistoryValue: SessionRecord['cell']['finalHistory'] = null;
  /**
   * Queued prompts the agent exited without getting; held until the composer takes them back,
   * and written with the intent so a restart keeps them.
   */
  private returnedPromptsValue: readonly QueuedPrompt[];
  /** The last held-prompt shape written to the intent, serialized, to skip unchanged writes. */
  private persistedHeldPromptsValue: string;
  /** The shape of a held-prompt write already in flight, serialized. */
  private pendingHeldPromptsValue: string | null = null;
  /** Held-prompt writes in flight; each new state triggers its own queued write. */
  private readonly heldPromptsWrites = new Set<Promise<void>>();
  /**
   * Whether this handle ever held prompts, so quitting writes the final list even if it looks
   * unchanged: an in-flight write may have persisted a shape it could not acknowledge.
   */
  private heldPromptsTouched: boolean;
  private desiredRevisionValue = 0;
  private freshRequested = false;
  // An in-flight attachment can carry options read before an explicit selection completed.
  // Keep that selection authoritative for this handle; fresh handles read persisted options.
  private readonly explicitOptions = new Map<string, string | boolean | null>();
  // A timed-out close must continue fencing later activations until it settles or its
  // provider connection is gone. Disposing the old cell alone cannot prove that.
  private providerClose: { record: SessionRecord; task: Promise<void>; failed: boolean } | null =
    null;
  /** Ends option changes the agent has not answered, so none outlives a stop, delete or quit. */
  private optionCalls = new AbortController();
  private optionChanges = 0;
  private readonly activation: LifecycleCell<
    void,
    SessionRecord,
    ActivationStartError,
    void,
    never
  >;

  constructor(
    readonly deps: ConversationHandleDeps,
    public descriptor: AcpStartInput,
    public initialQueueConsumed: boolean,
    public everMaterialized: boolean,
    retained?: RetainedPresentation,
    private unstarted = descriptor.sessionId === null,
    /** Prompts restored from the intent: held, never handed to the agent, in queue order. */
    heldPrompts: readonly QueuedPrompt[] = []
  ) {
    this.conversationId = descriptor.conversationId;
    this.returnedPromptsValue = [...heldPrompts];
    this.heldPromptsTouched = heldPrompts.length > 0;
    // Restored prompts are already on disk: only a change to them needs another write.
    this.persistedHeldPromptsValue = this.serializedHeldPrompts();
    this.retainedValue =
      retained ?? emptyRetainedPresentation(configuredFromDescriptor(descriptor));
    this.activation = createLifecycleCell({
      label: `acp-conversation:${this.conversationId}`,
      start: async (_input, scope) => {
        try {
          return await this.deps.materialize(scope);
        } finally {
          this.freshRequested = false;
        }
      },
      interrupt: (record) => this.interrupt(record),
      stop: async () => ok(),
      drainTimeoutMs: deps.activationDrainTimeoutMs,
      onLeaseDrainTimeout: (event) => deps.onLeaseDrainTimeout(event),
      onStateChanged: (change) => this.onActivationStateChanged(change.current),
      onObserverError: ({ error }) => deps.onActivationObserverError(error),
    });
  }

  get state(): ConversationHandleState {
    return this.stateValue;
  }

  get epoch(): number {
    return this.epochValue;
  }

  get deleted(): boolean {
    return this.stateValue === 'killed';
  }

  get disposed(): boolean {
    return this.disposedValue;
  }

  get desiredRevision(): number {
    return this.desiredRevisionValue;
  }

  get projection(): SessionLiveModels {
    return this.deps.projection;
  }

  /** Adds returned prompts at the end or, for ones ahead of them in the queue, before `beforeId`. */
  returnPrompts(prompts: readonly QueuedPrompt[], beforeId?: string): void {
    const known = new Set(this.returnedPromptsValue.map((prompt) => prompt.id));
    const added = prompts.filter((prompt) => !known.has(prompt.id));
    if (added.length === 0) return;
    const current = [...this.returnedPromptsValue];
    const at = current.findIndex((prompt) => prompt.id === beforeId);
    current.splice(at < 0 ? current.length : at, 0, ...added);
    this.setReturnedPrompts(current);
  }

  forgetReturnedPrompt(id: string): void {
    const kept = this.returnedPromptsValue.filter((prompt) => prompt.id !== id);
    if (kept.length !== this.returnedPromptsValue.length) this.setReturnedPrompts(kept);
  }

  private setReturnedPrompts(prompts: readonly QueuedPrompt[]): void {
    this.returnedPromptsValue = prompts;
    this.heldPromptsTouched = true;
    if (this.stateValue === 'suspended' || this.stateValue === 'stopping') this.publishSuspended();
    const record = this.recordValue;
    if (record && this.canPublishRecord(record)) this.syncRecord(record);
    this.persistHeldPromptsIfChanged();
  }

  /**
   * Prompts the agent exited without getting and the composer has not taken back yet, in the
   * order they were queued. These are the ones a restart must not lose.
   */
  private heldPrompts(): QueuedPrompt[] {
    return [...this.returnedPromptsValue];
  }

  private serializedHeldPrompts(): string {
    return JSON.stringify(persistedHeldPrompts(this.returnedPromptsValue));
  }

  /**
   * Writes the held prompts as soon as they change, so quitting before the composer takes them
   * back keeps them: a restart publishes them as returned prompts again. A suspended handle
   * writes them suspended, so the restart restores the conversation instead of resuming it.
   * A write is acknowledged only after it succeeds: a failed removal must stay retryable or a
   * restart would resurrect a prompt the composer has already taken back.
   */
  private persistHeldPromptsIfChanged(): void {
    if (!this.everMaterialized || this.disposedValue || this.stateValue === 'killed') return;
    const requested = this.serializedHeldPrompts();
    if (requested === this.pendingHeldPromptsValue) return;
    // A pending write of an older shape will read the current list when it runs; a later
    // change back to the last acknowledged shape still needs its own write, because that
    // pending write may have read the intermediate shape before this change landed.
    if (requested === this.persistedHeldPromptsValue && this.pendingHeldPromptsValue === null) {
      return;
    }
    this.pendingHeldPromptsValue = requested;
    this.trackHeldPromptsWrite(this.writeHeldPrompts(requested));
  }

  private trackHeldPromptsWrite(write: Promise<void>): void {
    this.heldPromptsWrites.add(write);
    void write.then(
      () => this.heldPromptsWrites.delete(write),
      () => this.heldPromptsWrites.delete(write)
    );
  }

  private async writeHeldPrompts(requested: string): Promise<void> {
    try {
      for (let attempt = 0; attempt < PROMPTS_WRITE_ATTEMPTS; attempt += 1) {
        const saved = await this.deps.saveIntent(this.heldPromptsSuspendedCause());
        if (saved.success) {
          // A later change may have been what this queued write actually persisted; keep the
          // older shape unacknowledged so the next change (or quit) writes the newer one.
          if (this.serializedHeldPrompts() === requested) {
            this.persistedHeldPromptsValue = requested;
          }
          return;
        }
      }
      this.deps.onHeldPromptsPersistError?.(
        new Error(
          requested === '[]'
            ? 'Failed to persist removed held prompts'
            : 'Failed to persist held prompts'
        )
      );
    } catch (error) {
      this.deps.onHeldPromptsPersistError?.(error);
    } finally {
      if (this.pendingHeldPromptsValue === requested) this.pendingHeldPromptsValue = null;
    }
  }

  private heldPromptsSuspendedCause(): string | undefined {
    return this.stateValue === 'active' || this.stateValue === 'materializing'
      ? undefined
      : 'returned-prompts';
  }

  /** A quit writes the final held list once more, retrying any failed removal. */
  private async flushHeldPrompts(): Promise<void> {
    if (!this.everMaterialized || this.stateValue === 'killed' || !this.heldPromptsTouched) return;
    while (this.heldPromptsWrites.size > 0) await Promise.allSettled([...this.heldPromptsWrites]);
    this.pendingHeldPromptsValue = null;
    this.trackHeldPromptsWrite(this.writeHeldPrompts(this.serializedHeldPrompts()));
    while (this.heldPromptsWrites.size > 0) await Promise.allSettled([...this.heldPromptsWrites]);
  }

  initializeSuspended(): void {
    if (this.stateValue !== 'closed') return;
    this.suspend();
  }

  beginMaterialization(): { epoch: number; signal: AbortSignal } | null {
    if (!this.isCurrent()) return null;
    this.epochValue += 1;
    this.materializationAbort?.abort(new Error('ACP materialization superseded'));
    this.materializationAbort = new AbortController();
    this.stateValue = 'materializing';
    this.recordValue = null;
    this.deps.projection.source.set({
      kind: 'active',
      snapshot: startingSnapshot(this.retainedValue),
    });
    this.deps.listProjector.upsert(this.materializationInput(), null, {
      lifecycle: 'starting',
      isGenerating: false,
      pendingPermissionCount: 0,
      backgroundAgentCount: 0,
      queuedPromptCount: 0,
    });
    return { epoch: this.epochValue, signal: this.materializationAbort.signal };
  }

  isEpochCurrent(epoch: number): boolean {
    return this.isCurrent() && this.epochValue === epoch;
  }

  isCurrent(): boolean {
    return !this.disposedValue && this.stateValue !== 'killed';
  }

  ensure(
    mode: AcpSessionStartMode = 'resume'
  ): Promise<Result<SessionRecord, ActivationStartError>> {
    if (!this.isCurrent()) {
      return Promise.resolve(acpErr.conversationNotFound(this.conversationId));
    }
    if (mode === 'fresh' && !this.freshRequested) {
      const state = this.activation.state();
      if (state.kind !== 'idle' && state.kind !== 'start-failed') {
        return Promise.resolve(
          acpErr.invalidState('The conversation already has an active session.')
        );
      }
      this.freshRequested = true;
    }
    return this.activation.start();
  }

  get isStartingFresh(): boolean {
    return this.freshRequested;
  }

  acquire(): Promise<Result<Lease<SessionRecord>, ActivationStartError>> {
    if (!this.isCurrent()) {
      return Promise.resolve(acpErr.conversationNotFound(this.conversationId));
    }
    return this.activation.acquire();
  }

  use<T, UseError>(
    operation: (record: SessionRecord) => Result<T, UseError> | Promise<Result<T, UseError>>
  ): Promise<Result<T, ActivationStartError | UseError>> {
    if (!this.isCurrent()) {
      return Promise.resolve(acpErr.conversationNotFound(this.conversationId));
    }
    return this.activation.use<T, ActivationStartError | UseError>(undefined, (record) => {
      if (!this.isCurrentRecord(record)) {
        return acpErr.conversationNotFound(this.conversationId);
      }
      return operation(record);
    });
  }

  /** Limits for one option change sent to the agent. */
  optionLimits(timeoutMs = OPTION_TIMEOUT_MS): RunWithTimeoutOptions {
    return { signal: this.optionCalls.signal, clock: this.deps.clock, timeoutMs };
  }

  get isChangingOption(): boolean {
    return this.optionChanges > 0;
  }

  async trackOptionChange<T>(change: () => Promise<T>): Promise<T> {
    this.optionChanges += 1;
    try {
      return await change();
    } finally {
      this.optionChanges -= 1;
    }
  }

  /**
   * The activation runs starts, option changes and stops one at a time, so an option change the
   * agent never answers would hold this stop back forever. A slow one gets the drain time to
   * finish, then it is ended.
   */
  async stopActivation(): Promise<Result<void, never>> {
    const timer = (this.deps.clock ?? systemClock).schedule(
      this.deps.activationDrainTimeoutMs,
      () => this.optionCalls.abort(new Error('The session was stopped before the agent answered.'))
    );
    try {
      return await this.activation.stop();
    } finally {
      timer.dispose();
      if (this.isCurrent() && this.optionCalls.signal.aborted) {
        this.optionCalls = new AbortController();
      }
    }
  }

  async interrupt(record: SessionRecord): Promise<void> {
    this.startProviderClose(record);
    await this.waitForProviderClose();
  }

  async waitForProviderClose(): Promise<Result<void, ActivationStartError>> {
    const closing = this.providerClose;
    if (!closing) return ok();
    if (this.deps.isConnectionCurrent && !this.deps.isConnectionCurrent(closing.record)) {
      this.providerClose = null;
      return ok();
    }
    if (closing.failed) this.startProviderClose(closing.record);
    const task = this.providerClose!.task;
    try {
      await runWithTimeout(() => task, {
        timeoutMs: this.deps.activationDrainTimeoutMs,
        clock: this.deps.clock,
      });
      return ok();
    } catch {
      return acpErr.invalidState(
        'The previous agent session has not finished closing. Retry restoring this conversation.'
      );
    }
  }

  private startProviderClose(record: SessionRecord): void {
    if (this.providerClose?.record === record && !this.providerClose.failed) return;
    const closing = { record, task: Promise.resolve(), failed: false };
    this.providerClose = closing;
    closing.task = Promise.resolve(this.deps.interruptRecord(record)).then(
      () => {
        if (this.providerClose === closing) this.providerClose = null;
      },
      (error: unknown) => {
        closing.failed = true;
        throw error;
      }
    );
    void closing.task.catch(() => {});
  }

  forceRemove(reason?: unknown): Promise<void> {
    return this.activation.forceRemove(reason);
  }

  hasActivation(): boolean {
    return this.activation.has();
  }

  runEviction(operation: () => Promise<void>): Promise<void> {
    if (this.evictionPromiseValue) return this.evictionPromiseValue;
    const pending = operation().finally(() => {
      if (this.evictionPromiseValue === pending) this.evictionPromiseValue = null;
    });
    this.evictionPromiseValue = pending;
    return pending;
  }

  waitForEviction(): Promise<void> {
    return this.evictionPromiseValue ?? Promise.resolve();
  }

  pendingEviction(): Promise<void> | null {
    return this.evictionPromiseValue;
  }

  attachProvisional(record: SessionRecord): void {
    if (!this.isEpochCurrent(record.epoch)) return;
    this.recordValue = record;
    this.syncRecord(record);
  }

  discardProvisional(record: SessionRecord): void {
    if (this.recordValue !== record) return;
    this.recordValue = null;
  }

  activate(record: SessionRecord): void {
    if (!this.isEpochCurrent(record.epoch) || this.recordValue !== record) return;
    this.materializationAbort = null;
    this.stateValue = 'active';
    this.syncRecord(record);
  }

  beginStopping(): void {
    if (this.stateValue === 'killed') return;
    this.stateValue = 'stopping';
    this.publishSuspended();
  }

  suspend(): void {
    if (this.stateValue === 'killed') return;
    this.materializationAbort = null;
    this.stateValue = 'suspended';
    this.publishSuspended();
  }

  close(): void {
    if (this.stateValue === 'killed') return;
    this.materializationAbort = null;
    this.stateValue = 'closed';
    this.deps.projection.source.set({ kind: 'closed' });
  }

  kill(reason: unknown = new Error('ACP conversation killed')): void {
    if (this.stateValue === 'killed') return;
    this.epochValue += 1;
    this.stateValue = 'killed';
    this.materializationAbort?.abort(reason);
    this.materializationAbort = null;
    this.optionCalls.abort(reason);
    this.recordValue = null;
    this.deps.projection.source.set({ kind: 'closed' });
    this.deps.listProjector.remove(this.conversationId);
    this.releaseProjection();
  }

  abortMaterialization(reason: unknown): void {
    this.materializationAbort?.abort(reason);
  }

  clearRecord(record: SessionRecord): void {
    if (this.recordValue !== record) return;
    this.recordValue = null;
  }

  currentRecord(): SessionRecord | undefined {
    if (
      this.stateValue === 'killed' ||
      this.stateValue === 'closed' ||
      this.stateValue === 'suspended'
    ) {
      return undefined;
    }
    return this.recordValue ?? undefined;
  }

  readyRecord(): SessionRecord | undefined {
    return this.stateValue === 'active' ? (this.recordValue ?? undefined) : undefined;
  }

  get suspendedHistory() {
    return this.stateValue === 'suspended' || this.stateValue === 'stopping'
      ? this.finalHistoryValue
      : null;
  }

  private retainFinalHistory(record: SessionRecord): void {
    const final = record.cell.finalHistory;
    if (!final || final === this.finalHistoryValue || !this.isEpochCurrent(record.epoch)) return;
    this.finalHistoryValue = final;
    if (this.activationWasUntouched && final.history.length === 0) {
      // Undo the crash-safety write made before dispatch, now that the first RPC
      // was definitively refused. Never replace a session with established history.
      this.unstarted = true;
      // If process exit already finished, don't turn its suspended intent back into
      // an active one. This still enables the next send on the surviving handle.
      if (this.stateValue !== 'suspended') this.saveIntent();
    }
    if (this.suspendedHistory) this.publishSuspended();
  }

  isCurrentRecord(record: SessionRecord): boolean {
    return (
      this.isEpochCurrent(record.epoch) &&
      this.recordValue === record &&
      (this.stateValue === 'materializing' ||
        this.stateValue === 'active' ||
        this.stateValue === 'stopping')
    );
  }

  syncRecord(record: SessionRecord): void {
    // The rejection may settle after bounded process-exit teardown. Only its
    // own generation can correct the history, never a later activation.
    if (record.cell.finalHistory) this.retainFinalHistory(record);
    if (!this.canPublishRecord(record)) return;
    if (this.stateValue === 'active') this.captureRetained(record);
    const snapshot = this.buildSnapshot(record);
    this.deps.projection.source.set({
      kind: 'active',
      snapshot,
    });
    this.deps.listProjector.upsert(record.input, record.cell, record.cell.sessionState);
  }

  sessionState() {
    const record = this.currentRecord();
    if (record && this.canPublishRecord(record)) return record.cell.sessionState;
    return this.stateValue === 'killed' || this.stateValue === 'closed'
      ? closedSessionState
      : this.suspendedHistory
        ? {
            ...suspendedSessionState,
            transcript: { ...this.suspendedHistory.position, activeTurn: null },
          }
        : suspendedSessionState;
  }

  materializationInput(): AcpStartInput {
    return {
      ...this.descriptor,
      ...(this.isStartingFresh ? { sessionId: null } : {}),
      initialQueue: this.initialQueueConsumed ? undefined : this.descriptor.initialQueue,
    };
  }

  get canStartFresh(): boolean {
    return this.unstarted;
  }

  async commitMaterialization(
    record: SessionRecord,
    unstarted: boolean
  ): Promise<Result<void, ActivationStartError>> {
    return this.persistSession(record, unstarted, { materialized: true });
  }

  async commitInitialQueue(record: SessionRecord): Promise<Result<void, ActivationStartError>> {
    return this.persistSession(record, false, { consumeInitialQueue: true });
  }

  /**
   * Takes back `commitInitialQueue` for a start that ended before sending anything, so the next
   * start sends the first prompts. A lost session already returned them to the composer.
   * Only a stopped start gets here, so the intent is written suspended.
   */
  async restoreInitialQueue(record: SessionRecord, unstarted: boolean): Promise<void> {
    if (!this.isEpochCurrent(record.epoch) || !this.initialQueueConsumed) return;
    if (record.cell.sessionGone) return;
    this.initialQueueConsumed = false;
    this.unstarted = unstarted;
    for (let attempt = 0; attempt < PROMPTS_WRITE_ATTEMPTS; attempt += 1) {
      if ((await this.deps.saveIntent('user')).success) return;
    }
  }

  updateOption(configId: string, value: string | boolean | null): void {
    this.explicitOptions.set(configId, value);
    const options = { ...this.descriptor.options };
    if (value === null) delete options[configId];
    else {
      options[configId] = value;
      if (this.recordValue?.clearedOptions) delete this.recordValue.clearedOptions[configId];
    }
    this.updateConfigured({ options });
    this.updateDescriptor({ options });
  }

  refreshDescriptor(descriptor: AcpStartInput): void {
    if (!this.isCurrent()) return;
    if (
      descriptor.sessionId &&
      descriptor.sessionId !== this.descriptor.sessionId &&
      !this.everMaterialized
    ) {
      this.unstarted = false;
    }
    const options = this.explicitOptions.size ? { ...descriptor.options } : descriptor.options;
    if (options)
      for (const [id, value] of this.explicitOptions) {
        if (value === null) delete options[id];
        else options[id] = value;
      }
    this.descriptor = {
      ...descriptor,
      options,
      // The runtime can observe a replacement session id before the host report converges. A
      // stale host value must not discard that newer runtime fact on the next activation.
      sessionId:
        this.everMaterialized && this.descriptor.sessionId
          ? this.descriptor.sessionId
          : descriptor.sessionId,
    };
    this.updateConfigured(configuredFromDescriptor(this.descriptor));
  }

  saveIntent(): void {
    if (this.isCurrent()) void this.deps.saveIntent();
  }

  async preserveSession(record: SessionRecord): Promise<Result<void, ActivationStartError>> {
    return this.persistSession(record, false);
  }

  private async persistSession(
    record: SessionRecord,
    unstarted: boolean,
    {
      materialized = false,
      consumeInitialQueue = false,
    }: {
      materialized?: boolean;
      consumeInitialQueue?: boolean;
    } = {}
  ): Promise<Result<void, ActivationStartError>> {
    if (!this.isCurrentRecord(record)) return acpErr.conversationNotFound(this.conversationId);
    const saved = await this.deps.persistIntent(() => {
      if (!this.isCurrentRecord(record) || record.cell.sessionGone) return null;
      const sessionId = record.cell.acpSessionId;
      const replacePresentation = materialized && record.resumeOutcome === 'replaced-by-new';
      const retained = replacePresentation
        ? emptyRetainedPresentation(this.retainedValue.configured)
        : this.retainedValue;
      const initialQueueConsumed = this.initialQueueConsumed || consumeInitialQueue;
      return {
        ...this.buildIntent(sessionId, retained, unstarted, initialQueueConsumed),
        onPersisted: () => {
          if (!this.isEpochCurrent(record.epoch)) return;
          this.descriptor = { ...this.descriptor, sessionId };
          if (!record.cell.sessionGone) this.unstarted = unstarted;
          this.initialQueueConsumed = initialQueueConsumed;
          if (replacePresentation) {
            this.retainedValue = emptyRetainedPresentation(this.retainedValue.configured);
          }
          if (materialized) {
            this.activationWasUntouched = unstarted;
            this.finalHistoryValue = null;
            this.everMaterialized = true;
          }
        },
      };
    });
    if (!saved.success) {
      return acpErr.initializeFailed(
        toSerializedError(
          new Error(`Could not preserve session continuity: ${saved.error.message}`)
        )
      );
    }
    return this.isCurrentRecord(record) ? ok() : acpErr.conversationNotFound(this.conversationId);
  }

  intentPayload(): { payload: Serializable; sessionId?: string | null } | null {
    if (!this.isCurrent()) return null;
    return this.buildIntent(this.descriptor.sessionId, this.retainedValue, this.unstarted);
  }

  private buildIntent(
    sessionId: string | null,
    retained: RetainedPresentation,
    unstarted: boolean,
    initialQueueConsumed = this.initialQueueConsumed
  ) {
    const payload = buildPersistedIntentPayload({
      descriptor: this.descriptor,
      retained,
      unstarted,
      initialQueueConsumed,
      sessionId,
      heldPrompts: this.heldPrompts(),
    });
    return { payload, sessionId };
  }

  async dispose(): Promise<void> {
    if (this.disposedValue) return;
    await this.flushHeldPrompts();
    this.disposedValue = true;
    this.optionCalls.abort(new Error('ACP conversation directory disposed'));
    if (this.stateValue !== 'killed') {
      this.epochValue += 1;
      this.materializationAbort?.abort(new Error('ACP conversation directory disposed'));
      this.materializationAbort = null;
    }
    await this.activation.dispose();
    if (this.stateValue !== 'killed') {
      this.stateValue = 'closed';
      this.recordValue = null;
      this.deps.projection.source.set({ kind: 'closed' });
    }
    this.releaseProjection();
  }

  private onActivationStateChanged(
    state: ReturnType<ConversationHandle['activation']['state']>
  ): void {
    switch (state.kind) {
      case 'ready':
        this.activate(state.value);
        if (this.stateValue === 'active') this.deps.onActivated(state.value);
        return;
      case 'stopping':
        this.beginStopping();
        return;
      case 'idle':
      case 'start-failed':
        if (this.everMaterialized) this.suspend();
        else this.close();
        return;
      case 'disposed':
        this.close();
        return;
      case 'starting':
      case 'stop-failed':
        return;
    }
  }

  private updateDescriptor(patch: Partial<AcpStartInput>): void {
    if (!this.isCurrent()) return;
    this.descriptor = { ...this.descriptor, ...patch };
    if (this.everMaterialized) void this.deps.saveIntent();
  }

  private canPublishRecord(record: SessionRecord): boolean {
    return (
      this.isEpochCurrent(record.epoch) &&
      this.recordValue === record &&
      (this.stateValue === 'materializing' || this.stateValue === 'active')
    );
  }

  private publishSuspended(): void {
    this.deps.projection.source.set({
      kind: 'suspended',
      retained: this.retainedValue,
      transcript: this.finalHistoryValue
        ? { ...this.finalHistoryValue.position, activeTurn: null }
        : null,
      returnedPrompts: this.returnedPromptsValue,
    });
    this.deps.listProjector.suspend(this.descriptor);
  }

  private buildSnapshot(record: SessionRecord): ActivationSnapshot {
    const state = record.cell.sessionState;
    const lastKnownCapabilities = mergeCapabilities(
      this.retainedValue.lastKnownCapabilities,
      record.cell.config,
      record.cell.configCatalog,
      this.stateValue === 'materializing'
    );
    return {
      state:
        this.stateValue === 'materializing' || this.returnedPromptsValue.length > 0
          ? {
              ...state,
              ...(this.stateValue === 'materializing' ? { canSubmit: true } : {}),
              ...(this.returnedPromptsValue.length > 0
                ? { returnedPrompts: [...this.returnedPromptsValue] }
                : {}),
            }
          : state,
      config: {
        ...retainedConfig({ ...this.retainedValue, lastKnownCapabilities }),
        ...(this.stateValue === 'active' && record.cell.configCatalog.kind === 'ready'
          ? {
              discoveryContext: acpConnectionCacheKey(record.input),
              clearedOptions: record.clearedOptions,
            }
          : {}),
      },
      usage: record.cell.usage ?? this.retainedValue.lastKnownUsage,
      plan: record.cell.transcript.plan,
      agents: record.cell.transcript.agents,
      terminals: this.deps.terminals.listByConversation(this.conversationId),
      mcpServers: this.withMcpStartupFailures(
        record,
        this.stateValue === 'materializing' && record.mcpServers.length === 0
          ? this.retainedValue.lastKnownMcpServers
          : record.mcpServers
      ),
    };
  }

  private withMcpStartupFailures(
    record: SessionRecord,
    servers: ActivationSnapshot['mcpServers']
  ): ActivationSnapshot['mcpServers'] {
    const failures = record.cell.mcpStartupFailures;
    if (failures.size === 0) return servers;
    const result = servers.map((server) => ({
      ...server,
      startupError: failures.get(server.name),
    }));
    for (const [name, startupError] of failures) {
      if (!servers.some((server) => server.name === name)) result.push({ name, startupError });
    }
    return result;
  }

  private releaseProjection(): void {
    if (this.projectionReleased) return;
    this.projectionReleased = true;
    this.deps.releaseProjection();
  }

  private captureRetained(record: SessionRecord): void {
    const nextContent = {
      configured: this.retainedValue.configured,
      lastKnownCapabilities: mergeCapabilities(
        this.retainedValue.lastKnownCapabilities,
        record.cell.config,
        record.cell.configCatalog
      ),
      lastKnownMcpServers: record.mcpServers,
      lastKnownUsage: record.cell.usage ?? this.retainedValue.lastKnownUsage,
    };
    if (sameRetainedContent(this.retainedValue, nextContent)) return;
    this.retainedValue = { ...nextContent, observedAt: this.deps.now() };
    if (this.everMaterialized) void this.deps.saveIntent();
  }

  private updateConfigured(patch: Partial<RetainedPresentation['configured']>): void {
    this.desiredRevisionValue += 1;
    this.retainedValue = {
      ...this.retainedValue,
      configured: { ...this.retainedValue.configured, ...patch },
    };
    if (this.stateValue === 'suspended') this.publishSuspended();
    if (this.stateValue === 'materializing' && this.recordValue === null) {
      this.deps.projection.source.set({
        kind: 'active',
        snapshot: startingSnapshot(this.retainedValue),
      });
    }
    const record = this.recordValue;
    if (record && this.canPublishRecord(record)) this.syncRecord(record);
  }
}

export type PersistedIntentInput = {
  descriptor: AcpStartInput;
  retained: RetainedPresentation;
  unstarted: boolean;
  initialQueueConsumed: boolean;
  /**
   * The provider session this write is about, which can be newer than the descriptor's while a
   * materialization is being committed. Defaults to the descriptor's.
   */
  sessionId?: string | null;
  /** Prompts the agent exited without getting, held until the composer takes them back. */
  heldPrompts?: readonly QueuedPrompt[];
};

/**
 * The one place the persisted ACP intent payload is built. The restore path (`SessionManager`
 * sanitizing an intent it could not rebuild a handle for) and a live handle must agree on every
 * field, or a restart drops what the other one wrote; `heldPrompts` is the field that used to
 * exist only in memory.
 */
export function buildPersistedIntentPayload(input: PersistedIntentInput): Serializable {
  const { descriptor, retained, unstarted, initialQueueConsumed, heldPrompts } = input;
  return {
    version: '1',
    conversationId: descriptor.conversationId,
    providerId: descriptor.providerId,
    cwd: descriptor.cwd,
    sessionId: input.sessionId === undefined ? descriptor.sessionId : input.sessionId,
    unstarted,
    initialQueueConsumed,
    configured: retained.configured,
    presentation: persistedPresentation(retained),
    ...(heldPrompts?.length ? { heldPrompts: persistedHeldPrompts(heldPrompts) } : {}),
  } as unknown as Serializable;
}

function startingSnapshot(retained: RetainedPresentation): ActivationSnapshot {
  return {
    state: { ...closedSessionState, lifecycle: 'starting', canSubmit: true },
    config: retainedConfig(retained),
    usage: retained.lastKnownUsage,
    plan: null,
    agents: [],
    terminals: [],
    mcpServers: retained.lastKnownMcpServers,
  };
}

function configuredFromDescriptor(descriptor: AcpStartInput): RetainedPresentation['configured'] {
  return {
    options: descriptor.options,
  };
}

function sameRetainedContent(
  retained: RetainedPresentation,
  next: Omit<RetainedPresentation, 'observedAt'>
): boolean {
  const { observedAt: _observedAt, ...current } = retained;
  return JSON.stringify(current) === JSON.stringify(next);
}

function mergeCapabilities(
  retained: RetainedPresentation['lastKnownCapabilities'],
  current: RetainedPresentation['lastKnownCapabilities'],
  catalog: SessionConfigCatalog,
  preservePendingCommands = false
): RetainedPresentation['lastKnownCapabilities'] {
  const capabilities =
    catalog.kind === 'ready'
      ? catalog.config
      : {
          options: current.options ?? retained.options,
        };
  return {
    ...capabilities,
    availableCommands:
      preservePendingCommands && current.availableCommands.length === 0
        ? retained.availableCommands
        : current.availableCommands,
  };
}

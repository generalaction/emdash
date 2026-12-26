import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SetSessionConfigOptionRequest,
} from '@agentclientprotocol/sdk';
import type { Result } from '@emdash/shared';
import { ok, toSerializedError } from '@emdash/shared';
import {
  runWithTimeout,
  TimeoutError,
  type RunWithTimeoutOptions,
} from '@emdash/shared/scheduling';
import type {
  AcpCancelTurnError,
  AcpPermissionRequest,
  AcpRuntimeError,
  AcpSendPromptError,
  AcpSetOptionError,
  AgentState,
  InvalidStateError,
  NormalizedEvent,
  PromptInput,
  QueuedPrompt,
  SessionConfigState,
  SessionState,
  SessionUsage,
  StopReason,
  ToolCallItem,
  ToolNode,
  TranscriptSubagent,
  TranscriptTurn,
  TranscriptTurnOutcome,
} from '#runtimes/acp/api';
import {
  AcpTranscriptParser,
  acpErr,
  createToolCallItem,
  makeToolId,
  SESSION_PLAN_ID,
} from '#runtimes/acp/api';
import { acceptsProviderValue } from '#runtimes/acp/api/models/config';
import { wrapHiddenContext } from '#runtimes/acp/api/models/prompt';
import { SubagentTranscripts } from '#runtimes/acp/api/reducer/subagent-transcripts';
import {
  type Command,
  type DomainEvent,
  type Effect,
  type PermissionOwner,
  SessionMachine,
  type SessionMachineContext,
} from '#runtimes/acp/node/machine/machine';
import {
  createMachineEffectDriver,
  type MachineEffectDriver,
} from '../machine/primitive/machine-effects';
import type { PromptAcceptance, SessionCellDeps, SessionPromptResult } from './cell-deps';
import { PermissionBroker } from './permission-broker';
import { RawAcpLog, type RawAcpEvent } from './raw-log';
import { isSessionNotFound } from './session-not-found';

export interface AcpChatHistory {
  committed: TranscriptTurn[];
  active: TranscriptTurn | null;
}

export type SessionConfigCatalog =
  | { kind: 'pending' }
  | {
      kind: 'ready';
      config: Pick<SessionConfigState, 'options'>;
    };

/** How long the agent may take to answer one option change, unless the caller sets a limit. */
export const OPTION_TIMEOUT_MS = 60_000;

export class SessionCell {
  readonly machine: SessionMachine;
  readonly transcript: AcpTranscriptParser;
  /** Transcripts of the conversation's subagents (ACP child sessions). */
  readonly subagents: SubagentTranscripts;
  readonly rawLog: RawAcpLog;
  /** Diagnostics belong to this activation, not to transcript history or retained config. */
  readonly mcpStartupFailures = new Map<string, string>();
  private readonly permissions = new PermissionBroker();
  private configCatalogState: SessionConfigCatalog['kind'] = 'pending';
  private quiesceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Queued prompts dequeued after the connection closed: they never reached the agent. */
  private unsent: QueuedPrompt[] = [];
  /** Set by `takeUnsentPrompts`: receives prompts found unsent after that. */
  private onLateUnsent: ((prompts: QueuedPrompt[]) => void) | null = null;
  /** Either a manual or a dequeued prompt can be refused just as process exit arrives. */
  private activeSend: Promise<Result<SessionPromptResult, AcpSendPromptError>> | null = null;
  /** Agent output received; a prompt the agent never answered or reacted to was not taken. */
  private agentOutputCount = 0;
  /** Evidence for this prompt, not a notification or a late update to an older tool. */
  private promptReactedTo = false;
  /** Set on session loss: retract from this seq, or keep the entire interrupted turn. */
  private lostTurn: { retractFrom: number | null } | null = null;
  private finalHistoryValue: Pick<AcpTranscriptParser, 'history' | 'position'> | null = null;
  private lastRunningAgentCount = 0;
  private readonly effectDriver: MachineEffectDriver<Effect>;
  private preparedPromptEffects: Effect[] | null = null;
  private disposed = false;
  private optionRequests = 0;
  private lastAnsweredOption = 0;

  constructor(private readonly deps: SessionCellDeps) {
    this.machine = new SessionMachine(deps.conversationId);
    this.transcript = new AcpTranscriptParser({ conversationId: deps.conversationId });
    this.subagents = new SubagentTranscripts(
      deps.conversationId,
      (sessionId) => this.deps.callbacks?.onSubagentTranscriptChanged?.(sessionId),
      { root: this.transcript, routeFor: deps.childTranscriptRoute }
    );
    this.rawLog = new RawAcpLog({
      conversationId: deps.conversationId,
      providerId: deps.providerId,
      acpSessionId: deps.acpSessionId,
      createdAt: new Date().toISOString(),
    });
    this.effectDriver = createMachineEffectDriver({
      interpret: (effect) => this.interpretEffect(effect),
      onDrain: ({ effects }) => {
        if (effects.some(isSessionStateEffect)) {
          this.deps.callbacks?.onSessionStateChanged?.();
        }
      },
      onInterpreterError: ({ error, effect }) => {
        this.deps.logger.warn('SessionCell: effect handler failed', {
          conversationId: this.conversationId,
          effect,
          error,
        });
      },
    });
  }

  get conversationId(): string {
    return this.deps.conversationId;
  }

  get acpSessionId(): string {
    return this.deps.acpSessionId;
  }

  get sessionGone(): boolean {
    return this.finalHistoryValue !== null;
  }

  get finalHistory() {
    return this.finalHistoryValue;
  }

  get sessionState(): SessionState {
    const state = this.machine.sessionState();
    return {
      ...state,
      // Partial replay is never an authoritative transcript position.
      transcript: this.finalHistory
        ? { ...this.finalHistory.position, activeTurn: null }
        : state.lifecycle === 'replaying'
          ? null
          : this.transcript.snapshot,
    };
  }

  get config(): SessionConfigState {
    return this.transcript.config;
  }

  get configCatalog(): SessionConfigCatalog {
    if (this.configCatalogState === 'pending') return { kind: 'pending' };
    const { options } = this.config;
    return {
      kind: 'ready',
      config: { options },
    };
  }

  get usage(): SessionUsage | null {
    return this.transcript.usage;
  }

  history(): AcpChatHistory {
    return {
      committed: structuredClone([...this.transcript.history]),
      active: this.transcript.activeTurn ? structuredClone(this.transcript.activeTurn) : null,
    };
  }

  exportParsedTranscript(): string {
    const history = this.history();
    return JSON.stringify(
      {
        meta: {
          conversationId: this.conversationId,
          providerId: this.deps.providerId,
          acpSessionId: this.acpSessionId,
          exportedAt: new Date().toISOString(),
        },
        committed: history.committed,
        active: history.active,
      },
      null,
      2
    );
  }

  recordRaw(event: RawAcpEvent): void {
    this.rawLog.record(event);
  }

  exportRawLog(): string {
    return this.rawLog.exportJson();
  }

  beginReplay(at = Date.now()): void {
    this.applyEvent({ type: 'ReplayStarted' });
    this.transcript.beginReplay(at);
    // A replay reports every child again.
    this.subagents.beginReplay();
    this.lastRunningAgentCount = 0;
  }

  prepareActivation(
    initialQueue: readonly PromptInput[],
    resumed: boolean
  ): Result<() => void, InvalidStateError> {
    if (this.preparedPromptEffects) {
      return acpErr.invalidState('Session activation is already prepared.');
    }
    const effects: Effect[] = [];
    this.preparedPromptEffects = effects;
    for (const prompt of initialQueue) {
      const queued = this.queuePrompt(prompt);
      if (!queued.success) return queued;
    }
    if (resumed) this.endReplay();
    else this.applySessionReady();
    return ok(() => {
      if (this.preparedPromptEffects !== effects) return;
      this.preparedPromptEffects = null;
      this.interpretEffects(effects);
    });
  }

  endReplay(at = Date.now()): void {
    const previousRunningAgentCount = this.lastRunningAgentCount;
    // Ending the replay settles children that never reported how their run ended.
    const parsers = [
      this.transcript,
      ...this.subagents.sessionIds().map((sessionId) => this.subagents.get(sessionId)!),
    ];
    const previousAgents = parsers.map((parser) => parser.agents);
    this.transcript.endReplay(at);
    this.subagents.endReplay(at);
    this.dispatchAgentsChangedIfNeeded(previousRunningAgentCount);
    parsers.forEach((parser, i) =>
      this.endFinishedChildSessions(previousAgents[i]!, parser.agents)
    );
    this.applyEvent({ type: 'ReplayEnded', status: 'complete' });
    this.emitTranscriptChanged();
    // Subagents were folded while replaying, when nothing was published for them.
    for (const sessionId of this.subagents.sessionIds()) {
      this.deps.callbacks?.onSubagentTranscriptChanged?.(sessionId);
    }
  }

  applySessionReady(meta?: { configOptions?: readonly SessionConfigOption[] | null }): void {
    this.applyEvent({ type: 'SessionReady' });
    this.seedTranscriptMeta(meta, 'complete');
  }

  applySessionLoaded(meta?: { configOptions?: readonly SessionConfigOption[] | null }): void {
    this.applyEvent({ type: 'SessionLoaded' });
    this.seedTranscriptMeta(meta, 'complete');
  }

  applySessionMeta(meta: { configOptions?: readonly SessionConfigOption[] | null }): void {
    this.seedTranscriptMeta(meta);
  }

  push(event: NormalizedEvent): void {
    if (event.kind === 'ignored') return;
    if (
      !this.promptReactedTo &&
      !(event.kind === 'message' && event.role === 'user') &&
      this.transcript.advancesForeground(event)
    )
      this.promptReactedTo = true;
    if (this.isTranscriptEvent(event) && !(event.kind === 'message' && event.role === 'user')) {
      this.agentOutputCount += 1;
    }
    if (event.kind === 'mcp_startup_failure') {
      this.mcpStartupFailures.set(event.server, event.error);
      this.deps.callbacks?.onSessionStateChanged?.();
      return;
    }

    const idleTranscriptEvent = this.isIdleAgentTranscriptEvent(event);
    if (idleTranscriptEvent) this.applyEvent({ type: 'AgentActivity', active: true });

    if (this.isTranscriptEvent(event) && !this.canAcceptTranscriptEvent()) {
      this.deps.logger.warn('SessionCell: dropping transcript update outside active turn', {
        conversationId: this.conversationId,
        phase: this.machine.phase.kind,
      });
      return;
    }

    const previousRunningAgentCount = this.lastRunningAgentCount;
    const previousAgents = this.transcript.agents;
    this.transcript.pushEvent(event);
    if (event.kind === 'subagent_session') {
      this.subagents.settle(event);
      // The child's row in this transcript changed.
      this.deps.callbacks?.onSubagentTranscriptChanged?.(event.sessionId);
    }
    if (event.kind === 'config') this.configCatalogState = 'ready';
    this.dispatchAgentsChangedIfNeeded(previousRunningAgentCount);
    this.endFinishedChildSessions(previousAgents, this.transcript.agents, event);
    if (idleTranscriptEvent) this.scheduleQuiesce();
    this.emitTranscriptChanged();
  }

  /** An update a subagent (ACP child session `sessionId`) sent on its own session. */
  pushSubagent(sessionId: string, event: NormalizedEvent): void {
    const previousRunningAgentCount = this.lastRunningAgentCount;
    const previousAgents = this.subagents.get(sessionId)?.agents ?? [];
    this.subagents.push(sessionId, event);
    // A subagent the child started keeps this conversation working too.
    this.dispatchAgentsChangedIfNeeded(previousRunningAgentCount);
    this.endFinishedChildSessions(
      previousAgents,
      this.subagents.get(sessionId)?.agents ?? [],
      event
    );
  }

  async prompt(
    input: PromptInput,
    acceptance?: PromptAcceptance
  ): Promise<Result<SessionPromptResult, AcpSendPromptError>> {
    const now = Date.now();
    const result = await this.sendPromptInternal(
      {
        id: acceptance?.id ?? crypto.randomUUID(),
        ...input,
        createdAt: now,
        updatedAt: now,
      },
      acceptance
    );
    return result;
  }

  queuePrompt(
    input: PromptInput,
    id: string = crypto.randomUUID()
  ): Result<void, InvalidStateError> {
    const now = Date.now();
    const result = this.dispatchFor<InvalidStateError>(
      {
        type: 'QueuePrompt',
        prompt: {
          id,
          ...input,
          createdAt: now,
          updatedAt: now,
        },
      },
      ['invalid_state']
    );
    if (!result.success) return result;
    return ok();
  }

  editQueuedPrompt(id: string, input: PromptInput): Result<void, InvalidStateError> {
    const result = this.dispatchFor<InvalidStateError>(
      {
        type: 'EditQueuedPrompt',
        id,
        input,
        updatedAt: Date.now(),
      },
      ['invalid_state']
    );
    if (!result.success) return result;
    return ok();
  }

  removeQueuedPrompt(id: string): Result<void, InvalidStateError> {
    const result = this.dispatchFor<InvalidStateError>({ type: 'RemoveQueuedPrompt', id }, [
      'invalid_state',
    ]);
    if (!result.success) return result;
    return ok();
  }

  reorderQueue(ids: readonly string[]): Result<void, InvalidStateError> {
    const result = this.dispatchFor<InvalidStateError>({ type: 'ReorderQueue', ids }, [
      'invalid_state',
    ]);
    if (!result.success) return result;
    return ok();
  }

  async cancel(): Promise<Result<void, AcpCancelTurnError>> {
    if (this.machine.agentTurnActive) {
      // The agent's own turn has no prompt result to close it, and the quiesce timer no longer
      // will once Stop clears the activity: close it here, before the queue continues.
      this.clearQuiesce();
      const previousRunningAgentCount = this.lastRunningAgentCount;
      this.transcript.settleTurn({ kind: 'cancelled', reason: 'cancelled' });
      this.dispatchAgentsChangedIfNeeded(previousRunningAgentCount);
      this.emitTranscriptChanged();
    }
    const dispatchResult = this.dispatchFor<AcpCancelTurnError>({ type: 'Cancel' }, [
      'invalid_state',
    ]);
    if (!dispatchResult.success) return dispatchResult;
    try {
      await this.deps.agent.cancel({ sessionId: this.acpSessionId });
      return ok();
    } catch (e) {
      return acpErr.cancelFailed(toSerializedError(e));
    }
  }

  /**
   * Cancel one child (subagent) session of this conversation. Providers that report
   * subagents as child sessions keep them running across a parent cancel; the parent's
   * Stop cancels each child explicitly. Does not touch this session's turn state.
   * Returns false (and logs) when the cancel could not be sent.
   */
  async cancelChildSession(childSessionId: string): Promise<boolean> {
    try {
      await this.deps.agent.cancel({ sessionId: childSessionId });
      return true;
    } catch (error) {
      this.deps.logger.warn('SessionCell: failed to cancel child session', {
        conversationId: this.conversationId,
        childSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async closeSession(): Promise<void> {
    if (!this.deps.agent.closeSession) return;
    await this.deps.agent.closeSession({ sessionId: this.acpSessionId });
  }

  resolvePermission(requestId: string, optionId: string): Result<void, InvalidStateError> {
    if (!this.machine.pendingPermissions.some((p) => p.requestId === requestId)) {
      return acpErr.invalidState(`No resolver for requestId '${requestId}'`);
    }
    const dispatchResult = this.dispatchFor<InvalidStateError>(
      { type: 'ResolvePermission', requestId, optionId },
      ['invalid_state']
    );
    if (!dispatchResult.success) return dispatchResult;
    this.rawLog.record({
      kind: 'permission_resolved',
      sessionId: this.acpSessionId,
      requestId,
      optionId,
    });
    this.permissions.settle(requestId, optionId);
    return ok();
  }

  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    if (params.sessionId === this.acpSessionId) this.promptReactedTo = true;
    const requestId = crypto.randomUUID();
    const request: AcpPermissionRequest = {
      requestId,
      toolCall: this.buildPermissionToolCall(requestId, params.toolCall),
      options: params.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
    };
    this.rawLog.record({
      kind: 'permission_request',
      sessionId: params.sessionId,
      request: params,
    });
    // Registered first: the machine may cancel the request at once.
    const response = this.permissions.request(request);
    this.applyEvent({
      type: 'PermissionRequested',
      request,
      owner: this.permissionOwner(params.sessionId),
    });
    return response;
  }

  /**
   * Changes one option at the agent. An agent that does not answer within `limits` fails the
   * change; if it answers later, the session still shows the configuration it reports.
   */
  async setOption(
    configId: string,
    value: string | boolean,
    limits: RunWithTimeoutOptions = { timeoutMs: OPTION_TIMEOUT_MS }
  ): Promise<Result<void, AcpSetOptionError>> {
    const option = this.config.options?.find((item) => item.id === configId);
    if (!option || !acceptsProviderValue(option, value)) {
      return acpErr.setConfigFailed({
        name: 'UnsupportedOption',
        message: `Unsupported value for ${configId}`,
      });
    }
    const allowed = this.dispatchFor<AcpSetOptionError>(
      { type: 'SetConfigOption', configId, value },
      ['invalid_state', 'set_config_failed']
    );
    if (!allowed.success) return allowed;
    const { agent } = this.deps;
    if (!agent.setSessionConfigOption) {
      return acpErr.setConfigFailed({
        name: 'UnsupportedOption',
        message: 'Agent does not support configuration updates',
      });
    }
    const request = {
      sessionId: this.acpSessionId,
      configId,
      ...(typeof value === 'boolean' ? { type: 'boolean', value } : { value }),
    } satisfies SetSessionConfigOptionRequest;
    try {
      await runWithTimeout(async () => {
        const order = ++this.optionRequests;
        const response = await agent.setSessionConfigOption!(request);
        if (this.disposed) throw new Error('The agent session has ended.');
        // Each answer carries the whole catalog, so a late one must not replace a newer one.
        if (order < this.lastAnsweredOption) return;
        this.lastAnsweredOption = order;
        this.seedTranscriptMeta({ configOptions: response.configOptions });
      }, limits);
      return ok();
    } catch (error) {
      return acpErr.setConfigFailed(
        toSerializedError(
          error instanceof TimeoutError
            ? new Error('The agent did not answer the option change in time.')
            : error
        )
      );
    }
  }

  settleTurn(outcome: TranscriptTurnOutcome): void {
    const previousRunningAgentCount = this.lastRunningAgentCount;
    this.transcript.settleTurn(outcome);
    this.dispatchAgentsChangedIfNeeded(previousRunningAgentCount);
    this.emitTranscriptChanged();
    this.applyEvent({ type: 'TurnEnded', outcome: machineOutcome(outcome) });
  }

  processClosed(exitCode: number | null): void {
    if (this.machine.lifecycle === 'closed') return;
    this.clearQuiesce();
    this.applyEvent({ type: 'ProcessClosed', exitCode });
  }

  /**
   * Takes every queued prompt that has not reached the agent out of this session, in queue
   * order, so that nothing (not even teardown ending the turn) can send it afterwards. A prompt
   * in flight found unsent later (its request fails after this) goes to `onLate`.
   */
  takeUnsentPrompts(onLate: (prompts: QueuedPrompt[]) => void): QueuedPrompt[] {
    const taken = [...this.unsent, ...this.machine.queuedPrompts];
    this.unsent = [];
    this.onLateUnsent = onLate;
    for (const prompt of this.machine.queuedPrompts) this.removeQueuedPrompt(prompt.id);
    return taken;
  }

  /** Waits, at most `timeoutMs`, to learn whether the in-flight prompt was refused. */
  async settlePendingSend(timeoutMs: number): Promise<void> {
    if (!this.activeSend) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)));
    await Promise.race([this.activeSend.catch(() => {}), timeout]);
    clearTimeout(timer);
  }

  private keepUnsent(prompt: QueuedPrompt): void {
    if (this.onLateUnsent) this.onLateUnsent([prompt]);
    else this.unsent.push(prompt);
  }

  dispose(): void {
    this.disposed = true;
    this.clearQuiesce();
    this.preparedPromptEffects = null;
    this.effectDriver.dispose();
    this.permissions.drain(this.machine.pendingPermissions);
    this.subagents.clear();
  }

  private dispatch(command: Command): Result<Effect[], AcpRuntimeError> {
    const result = this.machine.dispatch(command, this.context());
    if (!result.success) return result;
    this.interpretEffects(result.data);
    return result;
  }

  private dispatchFor<E extends AcpRuntimeError>(
    command: Command,
    expected: readonly E['type'][]
  ): Result<Effect[], E> {
    const result = this.dispatch(command);
    if (result.success) return result;
    if (expected.includes(result.error.type as E['type'])) return result as Result<Effect[], E>;
    throw new Error(`Unexpected ACP dispatch error '${result.error.type}'`);
  }

  private applyEvent(event: DomainEvent): void {
    this.interpretEffects(this.machine.apply(event));
  }

  private interpretEffects(effects: readonly Effect[]): void {
    this.effectDriver.run(effects);
  }

  private interpretEffect(effect: Effect): void {
    switch (effect.type) {
      case 'state':
      case 'permissionRequest':
        break;
      case 'permissionResolved':
        if (effect.cancelled) this.permissions.cancel(effect.requestId);
        // Answered or cancelled, it no longer holds the agent's own turn open.
        if (this.machine.agentTurnActive && this.machine.lifecycle !== 'closed') {
          this.scheduleQuiesce();
        }
        break;
      case 'closed':
        this.captureLostSessionHistory();
        this.deps.callbacks?.onClosed?.(effect.exitCode);
        break;
      case 'agentEvent':
        this.deps.callbacks?.onAgentEvent?.(effect.phase);
        break;
      case 'settleAgents':
        this.settleRunningAgents(effect.scope, effect.status);
        break;
      case 'sendPrompt':
        if (this.preparedPromptEffects) {
          this.preparedPromptEffects.push(effect);
          break;
        }
        if (this.deps.agent.signal?.aborted) {
          this.keepUnsent(effect.prompt);
          break;
        }
        this.deps.callbacks?.onSendQueuedPrompt?.(effect.prompt);
        void this.sendPromptInternal(effect.prompt).then(
          (result) => {
            if (!result.success) {
              this.deps.logger.warn('SessionCell: failed to send queued prompt', {
                conversationId: this.conversationId,
                error: result.error,
              });
            }
          },
          (error: unknown) => {
            this.deps.logger.error('SessionCell: queued prompt execution failed', {
              conversationId: this.conversationId,
              error,
            });
          }
        );
        break;
      case 'warn':
        this.deps.logger.warn(`SessionCell: ${effect.message}`, {
          conversationId: this.conversationId,
        });
        break;
    }
  }

  private async sendPromptInternal(
    prompt: QueuedPrompt,
    acceptance?: PromptAcceptance
  ): Promise<Result<SessionPromptResult, AcpSendPromptError>> {
    const decision = this.dispatchFor<AcpSendPromptError>({ type: 'Prompt', prompt }, [
      'invalid_state',
    ]);
    if (!decision.success) return decision;
    const started = decision.data.some(
      (effect) => effect.type === 'agentEvent' && effect.phase === 'start'
    );
    if (!started) {
      acceptance?.onAccepted({ queued: true });
      return ok({ queued: true });
    }

    const sending = this.runStartedPrompt(prompt, acceptance);
    this.activeSend = sending;
    try {
      return await sending;
    } finally {
      if (this.activeSend === sending) this.activeSend = null;
    }
  }

  private async runStartedPrompt(
    prompt: QueuedPrompt,
    acceptance?: PromptAcceptance
  ): Promise<Result<SessionPromptResult, AcpSendPromptError>> {
    const messageId = `${this.conversationId}-${this.machine.nextTurnIndex}-user`;
    this.transcript.pushEvent({
      kind: 'message',
      role: 'user',
      messageId,
      promptId: prompt.id,
      text: prompt.text,
      ...(prompt.attachments?.length
        ? {
            attachments: prompt.attachments.map((attachment, index) => ({
              id: attachment.id,
              name: attachment.name ?? `image-${index + 1}`,
              mimeType: attachment.mimeType,
            })),
          }
        : {}),
    });
    const optimisticSeq = this.transcript.activeTurn!.seq;
    this.emitTranscriptChanged();

    let outcome: TranscriptTurnOutcome;
    let result: Result<SessionPromptResult, AcpSendPromptError>;
    let handed = false;
    let requestedSessionId: string | undefined;
    let outputBefore = 0;
    try {
      const resolvedAttachments =
        acceptance?.resolvedAttachments ??
        (await Promise.all(
          (prompt.attachments ?? []).map((attachment) =>
            this.deps.resolveAttachment(this.deps.conversationId, attachment)
          )
        ));
      const promptRequest = {
        sessionId: this.acpSessionId,
        prompt: [
          ...resolvedAttachments.map((attachment) => ({
            type: 'image' as const,
            data: attachment.data,
            mimeType: attachment.mimeType,
          })),
          ...(prompt.text ? [{ type: 'text' as const, text: prompt.text }] : []),
          ...(prompt.hiddenContext
            ? [{ type: 'text' as const, text: wrapHiddenContext(prompt.hiddenContext) }]
            : []),
        ],
      };
      this.rawLog.record({
        kind: 'prompt',
        sessionId: this.acpSessionId,
        content: promptRequest.prompt,
      });
      acceptance?.onAccepted({ queued: false });
      handed = !this.deps.agent.signal?.aborted;
      outputBefore = this.agentOutputCount;
      this.promptReactedTo = false;
      requestedSessionId = promptRequest.sessionId;
      const response = await this.deps.agent.prompt(promptRequest);
      this.rawLog.record({
        kind: 'prompt_result',
        sessionId: this.acpSessionId,
        stopReason: response.stopReason,
      });
      outcome = outcomeFromStopReason(response.stopReason);
      result = ok({ queued: false });
    } catch (e) {
      this.rawLog.record({
        kind: 'prompt_result',
        sessionId: this.acpSessionId,
        stopReason: null,
      });
      outcome = { kind: 'error', reason: 'prompt_failed' };
      result = acpErr.promptFailed(toSerializedError(e));
      const terminated = requestedSessionId && this.deps.isPromptSessionTerminated?.(e);
      if (
        requestedSessionId &&
        (terminated || isSessionNotFound(e, requestedSessionId, this.deps.isSessionNotFound))
      ) {
        // A CLI can die after taking the prompt but before emitting any output.
        // Only a missing-session refusal with no reaction is safe to hand back.
        const refused = !terminated && !this.promptReactedTo;
        this.lostTurn = { retractFrom: refused ? optimisticSeq : null };
        if (!refused) this.transcript.settleTurn(outcome);
        // If process exit won the race, its cleanup has already run.
        if (this.disposed || this.machine.lifecycle === 'closed') this.captureLostSessionHistory();
        if (refused) this.keepUnsent(prompt);
        // Never TurnEnded here: that would commit a refused user turn and send the queue
        // head. Closing just this cell drains permissions and children; the adapter lives.
        if (!this.disposed) this.processClosed(null);
        return result;
      }
      // A queued prompt goes back to the user if the closed connection never wrote it, or if the
      // agent closed it without a word: a shutting-down agent can drop a prompt it was handed.
      const silent = this.agentOutputCount === outputBefore;
      if (!acceptance && this.deps.agent.signal?.aborted && (!handed || silent)) {
        this.keepUnsent(prompt);
      }
    }
    // Teardown is bounded, so the provider can answer after this activation was disposed.
    if (this.disposed) {
      this.deps.logger.debug('SessionCell: provider answered after the activation ended', {
        conversationId: this.conversationId,
        outcome,
      });
      return result;
    }
    this.settleTurn(outcome);
    return result;
  }

  /** ProcessClosed settles all child rows before its closed effect notifies the host. */
  private captureLostSessionHistory(): void {
    if (!this.lostTurn) return;
    const { retractFrom } = this.lostTurn;
    this.lostTurn = null;
    // A provider echo can move the optimistic user message into history as a separate turn.
    const history =
      retractFrom === null
        ? this.transcript.history
        : this.transcript.history.filter((turn) => turn.seq < retractFrom);
    this.finalHistoryValue = {
      history,
      position: {
        ...this.transcript.position,
        historyRevision: this.transcript.historyRevision + 1,
        lastCommittedTurnSeq: history.at(-1)?.seq ?? null,
      },
    };
    this.emitTranscriptChanged();
  }

  private seedTranscriptMeta(
    meta?: {
      configOptions?: readonly SessionConfigOption[] | null;
    },
    catalogBoundary: 'incremental' | 'complete' = 'incremental'
  ): void {
    if (!meta && catalogBoundary === 'incremental') return;
    const configOptions = meta?.configOptions;
    const completesCatalog =
      configOptions !== undefined ||
      (catalogBoundary === 'complete' && this.configCatalogState === 'pending');
    if (completesCatalog) {
      this.transcript.pushEvent({
        kind: 'config',
        options: configOptions ?? [],
      });
      this.configCatalogState = 'ready';
    }
    if (completesCatalog) {
      this.emitTranscriptChanged();
    }
  }

  private permissionOwner(sessionId: string): PermissionOwner {
    if (sessionId !== this.acpSessionId) return { kind: 'child', sessionId };
    const sessionlessAgentRuns = this.transcript.agents.some(
      (agent) =>
        agent.background === true &&
        agent.status === 'running' &&
        !this.subagents.hasSession(agent.agentId)
    );
    return { kind: sessionlessAgentRuns ? 'unattributed' : 'turn' };
  }

  /**
   * Cancels the requests of the children whose run is over: those `event` reports as ended,
   * and the agents of one transcript that went from `previous` to `agents` by finishing.
   */
  private endFinishedChildSessions(
    previous: readonly AgentState[],
    agents: readonly AgentState[],
    event?: NormalizedEvent
  ): void {
    const ended = new Set<string>();
    if (agents !== previous) {
      const finishedBefore = new Set(
        previous.filter((agent) => agent.status !== 'running').map((agent) => agent.agentId)
      );
      for (const agent of agents) {
        if (agent.status !== 'running' && !finishedBefore.has(agent.agentId)) {
          ended.add(agent.agentId);
        }
      }
    }
    const reported = event && reportedEndedChild(event, agents);
    if (reported) ended.add(reported);
    for (const childSessionId of ended) {
      this.applyEvent({ type: 'ChildSessionEnded', childSessionId });
    }
  }

  private dispatchAgentsChangedIfNeeded(previousRunningAgentCount: number): void {
    const nextRunningAgentCount =
      this.transcript.agents.filter(
        (agent) => agent.background === true && agent.status === 'running'
      ).length + this.subagents.runningNestedCount();
    if (nextRunningAgentCount === previousRunningAgentCount) return;
    this.lastRunningAgentCount = nextRunningAgentCount;
    this.applyEvent({ type: 'AgentsChanged', runningCount: nextRunningAgentCount });
  }

  private settleRunningAgents(scope: 'turn' | 'all', status: 'completed' | 'failed'): void {
    this.settleAgentsOf(null, this.transcript, scope, status);
    if (scope !== 'all') return;
    // Subagents the children started (nested) are background work of this conversation too.
    for (const sessionId of this.subagents.sessionIds()) {
      const parser = this.subagents.get(sessionId);
      if (parser) this.settleAgentsOf(sessionId, parser, scope, status);
    }
  }

  /** Settles the running agents of this conversation's transcript, or of child `owner`'s. */
  private settleAgentsOf(
    owner: string | null,
    parser: AcpTranscriptParser,
    scope: 'turn' | 'all',
    status: 'completed' | 'failed'
  ): void {
    const runningAgents = parser.agents.filter((agent) => {
      if (agent.status !== 'running') return false;
      return scope === 'all' || agent.background !== true;
    });
    const push = (event: NormalizedEvent) =>
      owner === null ? this.push(event) : this.pushSubagent(owner, event);

    for (const agent of runningAgents) {
      if (this.subagents.row(this.transcript, agent.agentId)) {
        // A child session: end its run as stopped, which also settles its row and transcript.
        push({
          kind: 'subagent_session',
          sessionId: agent.agentId,
          state: 'idle',
          stopReason: status === 'completed' ? 'end_turn' : 'cancelled',
        });
        continue;
      }
      push({
        kind: 'subagent_update',
        agentId: agent.agentId,
        toolCallId: agent.toolCallId,
        status,
      });
    }
  }

  /**
   * The last state of each subagent before this cell goes away: its row with any open run
   * marked `unknown` (no longer observed) and its config.
   */
  subagentFinalSnapshots(): Array<{
    sessionId: string;
    row: TranscriptSubagent | null;
    config: SessionConfigState;
  }> {
    return this.subagents.observedSessionIds().map((sessionId) => {
      const row = this.subagents.row(this.transcript, sessionId);
      const open = row && (row.state === 'running' || row.state === 'requires_action');
      return {
        sessionId,
        row: open ? { ...row, state: 'unknown' as const } : row,
        config:
          this.subagents.get(sessionId)?.config ??
          this.subagents.droppedConfig(sessionId) ??
          this.config,
      };
    });
  }

  private scheduleQuiesce(): void {
    if (this.quiesceTimer) clearTimeout(this.quiesceTimer);
    this.quiesceTimer = setTimeout(() => {
      this.quiesceTimer = null;
      if (!this.machine.agentTurnActive || this.machine.holdsAgentTurn) return;
      this.transcript.settleTurn({ kind: 'done', reason: 'quiesced' });
      this.emitTranscriptChanged();
      this.applyEvent({ type: 'AgentActivity', active: false });
    }, 250);
  }

  private clearQuiesce(): void {
    if (!this.quiesceTimer) return;
    clearTimeout(this.quiesceTimer);
    this.quiesceTimer = null;
  }

  private context(): SessionMachineContext {
    return {
      configOptionIds: (this.config.options ?? []).map((option) => option.id),
    };
  }

  private isTranscriptEvent(event: NormalizedEvent): boolean {
    switch (event.kind) {
      case 'notification':
      case 'message':
      case 'thinking':
      case 'tool_call':
      case 'tool_update':
      case 'subagent':
      case 'search':
      case 'mcp_tool':
      case 'web_fetch':
      case 'plan':
        return true;
      default:
        return false;
    }
  }

  private isIdleAgentTranscriptEvent(event: NormalizedEvent): boolean {
    return (
      this.machine.phase.kind === 'ready' &&
      this.transcript.advancesForeground(event) &&
      !(event.kind === 'message' && event.role === 'user')
    );
  }

  private canAcceptTranscriptEvent(): boolean {
    return (
      this.machine.phase.kind === 'working' ||
      this.machine.phase.kind === 'replaying' ||
      this.machine.phase.kind === 'ready' ||
      this.machine.agentTurnActive
    );
  }

  private buildPermissionToolCall(
    requestId: string,
    rawToolCall: RequestPermissionRequest['toolCall'] | undefined
  ): ToolCallItem {
    const activeTurn = this.transcript.activeTurn;
    const toolCallId = rawToolCall?.toolCallId ?? requestId;
    if (activeTurn) {
      const id = makeToolId(activeTurn.id, toolCallId);
      const existing = findToolCall(activeTurn.items, id, toolCallId);
      if (existing) return structuredClone(existing);
    }

    return createToolCallItem({
      id: activeTurn ? makeToolId(activeTurn.id, toolCallId) : `permission:${toolCallId}`,
      seq: 0,
      toolCallId,
      title: rawToolCall?.title ?? 'Permission request',
      toolKind: rawToolCall?.kind ?? null,
      status: 'pending',
      parentToolCallId: undefined,
    });
  }

  private emitTranscriptChanged(): void {
    this.deps.callbacks?.onTranscriptChanged?.();
  }
}

function findToolCall(
  items: Array<ToolNode | { kind: string; id: string }>,
  id: string,
  toolCallId: string
): ToolCallItem | undefined {
  for (const item of items) {
    if (item.kind.endsWith('-tool-call') && 'toolCallId' in item) {
      if (item.id === id || item.toolCallId === toolCallId) return item as ToolCallItem;
      const found = findToolCall((item as ToolCallItem).children ?? [], id, toolCallId);
      if (found) return found;
    } else if (item.kind === 'tool-group' && 'children' in item) {
      const found = findToolCall(item.children as ToolNode[], id, toolCallId);
      if (found) return found;
    }
  }
  return undefined;
}

/** The child whose run `event` reports as ended, also when it only names the launching call. */
function reportedEndedChild(
  event: NormalizedEvent,
  agents: readonly AgentState[]
): string | undefined {
  if (event.kind === 'subagent_session') {
    return event.state === 'idle' ? event.sessionId : undefined;
  }
  if (event.kind !== 'subagent' && event.kind !== 'subagent_update') return undefined;
  if (event.status !== 'completed' && event.status !== 'failed') return undefined;
  return event.agentId ?? agents.find((agent) => agent.toolCallId === event.toolCallId)?.agentId;
}

function machineOutcome(
  outcome: TranscriptTurnOutcome
): { kind: 'stopped'; stopReason: StopReason } | { kind: 'errored' } {
  if (outcome.kind === 'error') return { kind: 'errored' };
  if (outcome.kind === 'cancelled') return { kind: 'stopped', stopReason: 'cancelled' };
  return { kind: 'stopped', stopReason: toStopReason(outcome.reason) };
}

function outcomeFromStopReason(stopReason: StopReason): TranscriptTurnOutcome {
  if (stopReason === 'cancelled') return { kind: 'cancelled', reason: stopReason };
  return { kind: 'done', reason: stopReason };
}

function isSessionStateEffect(effect: Effect): boolean {
  return (
    effect.type === 'state' ||
    effect.type === 'permissionRequest' ||
    effect.type === 'permissionResolved'
  );
}

function toStopReason(reason: TranscriptTurnOutcome['reason']): StopReason {
  switch (reason) {
    case 'cancelled':
    case 'end_turn':
    case 'max_tokens':
    case 'max_turn_requests':
    case 'refusal':
      return reason;
    default:
      return 'end_turn';
  }
}

export { SESSION_PLAN_ID };

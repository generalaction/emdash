import type {
  CreateTerminalRequest,
  CreateTerminalResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import type { Result } from '@emdash/shared';
import { err, ok, toSerializedError } from '@emdash/shared';
import type { Scope } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import type {
  AcpCancelTurnError,
  AcpChangeQueuePromptOrderError,
  AcpDeleteQueuedPromptError,
  AcpEditQueuedPromptError,
  AcpExportRawLogError,
  AcpExportTranscriptError,
  AcpTerminateError,
  AcpResolvePermissionError,
  AcpSendPromptError,
  AcpSetOptionError,
  AcpStartError,
  AcpSessionStartMode,
  HistoryPage,
  NormalizedEvent,
  QueuedPrompt,
  SessionState,
} from '#runtimes/acp/api';
import { ACP_UNAMBIGUOUS_START_ERROR_TYPES, acpErr } from '#runtimes/acp/api';
import { acceptsProviderValue } from '#runtimes/acp/api/models/config';
import type { AcpSetOptionResult } from '#runtimes/acp/api/schemas';
import type { FsPort } from '#runtimes/acp/node/agent-ports/fs-port';
import type { AgentTerminalManager } from '#runtimes/acp/node/agent-ports/terminal-manager';
import type { TerminalPort } from '#runtimes/acp/node/agent-ports/terminal-port';
import type {
  AcpConnectionContext,
  AcpConnectionSource,
} from '#runtimes/acp/node/connection/source';
import type { AcpChatHistory, SessionCell } from '#runtimes/acp/node/session/cell';
import {
  closedSessionState,
  createAcpSessionLiveHost,
  createAcpSessionsLiveHost,
  createAcpSubagentLiveHost,
  subagentModelKey,
  type SubagentSnapshot,
  suspendedSessionState,
  type AcpSessionLiveHost,
  type AcpSessionsLiveHost,
  type AcpSubagentLiveHost,
  type SessionLiveModels,
  type RetainedPresentation,
  type SessionsListModel,
} from '#runtimes/acp/node/state/live-models';
import type { SessionIntent } from '#services/session-intents/api';
import type {
  ActivityFields,
  ConversationSessionLifecycle,
  EvictOptions,
  SessionSnapshotJudgment,
} from '#services/session-lifecycle/api';
import { createSessionLifecycle } from '#services/session-lifecycle/node';
import { buildPersistedIntentPayload, ConversationHandle } from './conversation-handle';
import type { ActivationStartError, SessionRecord } from './conversation-types';
import { persistedIntentV1Schema } from './session-intent-schemas';
import { SessionMaterializer } from './session-materializer';
import { routeOwnerId, SessionRouter, type ChildStopClaim } from './session-router';
import { SessionsListProjector, type SuspendedIntentListEntry } from './sessions-list-projector';
import type { AcpRuntimeDeps, AcpStartInput, SendPromptInput } from './types';

const DEFAULT_ACTIVATION_DRAIN_TIMEOUT_MS = 5_000;

/**
 * How long a requested option change may take, with the options reapplied after it. Shorter than
 * the 30 s after which Wire callers give up, so they learn what happened.
 */
const OPTION_CHANGE_TIMEOUT_MS = 25_000;

export type AcpWakeFailure = {
  kind: 'wake-failed';
  error: AcpStartError;
};

export type SessionManagerInspection = {
  retained: string[];
  indexedSuspended: string[];
  running: string[];
  materializing: string[];
  pendingEvictions: string[];
};

export function isAcpWakeFailure(error: unknown): error is AcpWakeFailure {
  return (
    typeof error === 'object' &&
    error !== null &&
    'kind' in error &&
    error.kind === 'wake-failed' &&
    'error' in error
  );
}

/** How long a session ending after its process exited waits for an in-flight prompt to fail. */
const UNSENT_SETTLE_MS = 500;

type SuspendedIntentEntry = {
  unstarted: boolean;
  initialQueueConsumed: boolean;
  /** Prompts the intent held when it was last written, restored as returned prompts. */
  heldPrompts: readonly QueuedPrompt[];
  descriptor: AcpStartInput;
  retained: RetainedPresentation;
  summary: SuspendedIntentListEntry;
};

export class SessionManager {
  readonly sessionHost: AcpSessionLiveHost = createAcpSessionLiveHost();
  readonly sessionsHost: AcpSessionsLiveHost = createAcpSessionsLiveHost();
  readonly subagentHost: AcpSubagentLiveHost = createAcpSubagentLiveHost(
    (conversationId, sessionId) => this.subagentSnapshot(conversationId, sessionId)
  );
  readonly sessionsList: SessionsListModel = this.sessionsHost.model;
  readonly router: SessionRouter;
  private readonly retained = new Map<string, ConversationHandle>();
  private readonly suspendedIntents = new Map<string, SuspendedIntentEntry>();
  private readonly clock: Clock;
  private readonly lifecycle: ConversationSessionLifecycle;
  private readonly listProjector: SessionsListProjector;
  private readonly materializer: SessionMaterializer;
  private initialReconcilePromise: Promise<void> | null = null;
  /** For each reconcile in flight, the conversations deleted since it read the stored intents. */
  private readonly reconciles = new Set<Set<string>>();
  private readonly deletions = new Map<string, Promise<Result<void, AcpTerminateError>>>();
  /** Reconcile's rewrites of stored intents: a delete or start waits for them. */
  private readonly sanitizations = new Map<string, Promise<void>>();
  /** Starts and attaches still waiting to run, which a delete cancels. */
  private readonly waitingStarts = new Set<{ conversationId: string; deleted: boolean }>();

  constructor(
    private readonly deps: AcpRuntimeDeps & { logger: Logger },
    private readonly connections: AcpConnectionSource,
    private readonly terminals: AgentTerminalManager,
    private readonly ports: { fs: FsPort; terminals: TerminalPort }
  ) {
    this.clock = deps.clock ?? systemClock;
    this.router = new SessionRouter(
      {
        onSessionUpdate: (conversationId, connection, params, event) =>
          this.handleSessionUpdate(conversationId, connection, params, event),
        onPermissionRequest: (conversationId, connection, params) =>
          this.handlePermissionRequest(conversationId, connection, params),
        onCreateTerminal: (conversationId, connection, params) =>
          this.handleCreateTerminal(conversationId, connection, params),
        onChildSessionUpdate: (conversationId, childSessionId, connection, params, event) =>
          this.handleChildSessionUpdate(conversationId, childSessionId, params, event),
        onChildStopDue: (conversationId, connection, claim) =>
          this.handleChildStopDue(conversationId, connection, claim),
      },
      deps.logger
    );
    this.listProjector = new SessionsListProjector(
      this.sessionsList,
      this.clock,
      (conversationId) => this.lifecycle.activity(conversationId)
    );
    this.materializer = new SessionMaterializer(deps, connections, {
      isCurrent: (entry, epoch) => entry.isEpochCurrent(epoch),
      onRecordCreated: (record, scope) => {
        record.conversation.attachProvisional(record);
        scope.add(() => this.teardownRecord(record));
      },
      onRecordChanged: (record) => record.conversation.syncRecord(record),
      onSubagentChanged: (record, sessionId) =>
        this.publishSubagent(record.input.conversationId, sessionId),
      onRecordClosed: (record) => {
        if (!record.conversation.isCurrentRecord(record)) return;
        void this.stop(
          record.input.conversationId,
          record.cell.sessionGone ? 'session-gone' : 'process-exited'
        );
      },
      discardRecord: (record) => {
        record.conversation.discardProvisional(record);
        return this.teardownRecord(record);
      },
      registerRoute: (processOwner, acpSessionId, conversationId) =>
        this.router.register(processOwner, acpSessionId, conversationId),
      beginLoad: (processOwner, acpSessionId, conversationId) =>
        this.router.beginLoad(processOwner, acpSessionId, conversationId),
      beginNew: (processOwner) => this.router.beginNew(processOwner),
      childTranscriptRoute: (processOwner, conversationId, sessionId) =>
        this.router.childTranscriptRoute(processOwner, conversationId, sessionId),
    });
    this.lifecycle = createSessionLifecycle({
      name: 'SessionManager',
      logger: deps.logger,
      clock: this.clock,
      idlePolicy: deps.lifecycle?.session,
      sweepIntervalMs: deps.lifecycle?.sweepIntervalMs,
      entries: () => this.runningConversationIds(),
      snapshot: (conversationId) => this.lifecycleSnapshot(conversationId),
      syncListEntry: (conversationId, activity) =>
        this.syncSessionActivity(conversationId, activity),
      deactivate: async (conversationId, cause) => {
        await this.stop(conversationId, cause);
      },
      evictSteps: [
        {
          name: 'activation',
          run: async (key) => {
            await this.retained.get(key)?.stopActivation();
          },
        },
      ],
      conversation: {
        intents: deps.intents,
        reports: deps.conversationReports,
        activePayload: (conversationId) => this.activeIntentPayload(conversationId),
      },
    });
  }

  async attach(input: AcpStartInput): Promise<Result<{ sessionId: string | null }, AcpStartError>> {
    return this.openConversation(input.conversationId, () => {
      const existing = this.getOrRestoreHandle(input.conversationId);
      const entry =
        existing ??
        this.createHandle(input, {
          suspended: true,
          consumed: input.sessionId !== null || !input.initialQueue?.length,
          everMaterialized: input.sessionId !== null,
        });
      if (existing) entry.refreshDescriptor(input);
      entry.saveIntent();
      return { sessionId: entry.descriptor.sessionId };
    });
  }

  async startSession(
    input: AcpStartInput,
    mode: AcpSessionStartMode
  ): Promise<
    Result<
      {
        sessionId: string;
      },
      AcpStartError
    >
  > {
    const opened = await this.openConversation(input.conversationId, () => {
      const existing = this.retained.get(input.conversationId);
      const restored = existing ? null : this.getOrRestoreHandle(input.conversationId);
      const entry =
        existing ??
        restored ??
        this.createHandle(input, {
          suspended: false,
          everMaterialized: input.sessionId !== null,
        });
      if (restored || (!entry.initialQueueConsumed && !entry.descriptor.initialQueue?.length)) {
        entry.refreshDescriptor(input);
      }
      if (entry.descriptor.sessionId) entry.saveIntent();
      this.lifecycle.recordInput(input.conversationId);
      return { entry, created: !existing };
    });
    if (!opened.success) return opened;
    return this.activateEntry(opened.data.entry, opened.data.created, mode);
  }

  private async activateEntry(
    entry: ConversationHandle,
    removeOnInitialFailure: boolean,
    mode: AcpSessionStartMode
  ): Promise<
    Result<
      {
        sessionId: string;
      },
      AcpStartError
    >
  > {
    const started = await entry.ensure(mode);
    if (!started.success) {
      if (started.error.type === 'conversation_not_found') {
        return acpErr.invalidState('ACP conversation was deleted while starting');
      }
      // Rejecting a fresh request must not disturb a concurrent resume or a live session.
      if (mode === 'fresh') return err(started.error);
      if (removeOnInitialFailure && !entry.everMaterialized && entry.state !== 'killed') {
        entry.kill(started.error);
        await entry.forceRemove(started.error);
        this.removeHandle(entry);
        await this.evict(entry.conversationId, { intent: 'keep' });
      } else if (entry.state !== 'killed') {
        entry.suspend();
      }
      return err(started.error);
    }

    entry.saveIntent();
    return ok({
      sessionId: started.data.cell.acpSessionId,
    });
  }

  private async startActivation(
    entry: ConversationHandle,
    scope: Scope
  ): Promise<Result<SessionRecord, ActivationStartError>> {
    const closed = await entry.waitForProviderClose();
    if (!closed.success) return closed;
    const materialization = entry.beginMaterialization();
    if (!materialization) return acpErr.conversationNotFound(entry.conversationId);
    const input = entry.materializationInput();
    if (!entry.initialQueueConsumed && !entry.descriptor.initialQueue?.length) {
      return acpErr.invalidState(
        'The saved initial prompts must be supplied before starting this conversation.'
      );
    }

    const materialized = await this.materializer.materialize(
      entry,
      input,
      materialization.epoch,
      scope,
      materialization.signal
    );
    if (!materialized.success) return materialized;

    const { record, unstarted } = materialized.data;
    const configuredRevision = entry.desiredRevision;
    const committed = await entry.commitMaterialization(record, unstarted);
    if (!committed.success) return committed;
    try {
      if (entry.desiredRevision !== configuredRevision) {
        await this.materializer.applyDesiredConfiguration(record, entry);
        if (!entry.isCurrentRecord(record))
          return acpErr.conversationNotFound(entry.conversationId);
      }
      const prepared = record.cell.prepareActivation(
        record.input.initialQueue ?? [],
        record.resumeOutcome === 'loaded'
      );
      if (!prepared.success) return prepared;
      if (entry.pendingEviction()) return acpErr.invalidState('Session startup was stopped.');
      if (record.input.initialQueue?.length) {
        const committedQueue = await entry.commitInitialQueue(record);
        const stopped = entry.pendingEviction() !== null;
        if (!committedQueue.success || stopped) {
          await entry.restoreInitialQueue(record, unstarted);
          if (!committedQueue.success && !stopped) return committedQueue;
          return acpErr.invalidState('Session startup was stopped.');
        }
      }
      prepared.data();
    } catch (error) {
      return acpErr.initializeFailed(toSerializedError(error));
    }
    for (const [id, value] of Object.entries(record.clearedOptions ?? {})) {
      if (entry.descriptor.options?.[id] === value) entry.updateOption(id, null);
    }
    return ok(record);
  }

  sendPrompt(input: SendPromptInput): Promise<Result<{ queued: boolean }, AcpSendPromptError>> {
    return new Promise((resolve, reject) => {
      void this.runPrompt(input, (accepted) => resolve(ok(accepted))).then(
        (result) => {
          if (result.success) resolve(result);
          else {
            const error = result.error;
            resolve(err(isAcpWakeFailure(error) ? error.error : error));
          }
        },
        (error: unknown) => {
          this.deps.logger.error('ACP prompt execution failed', {
            conversationId: input.conversationId,
            error,
          });
          reject(error);
        }
      );
    });
  }

  private async runPrompt(
    input: SendPromptInput,
    onAccepted: (result: { queued: boolean }) => void
  ): Promise<Result<{ queued: boolean }, AcpSendPromptError | AcpWakeFailure>> {
    const entry = this.retained.get(input.conversationId);
    if (!entry || entry.deleted) return acpErr.conversationNotFound(input.conversationId);
    await entry.waitForEviction();
    if (!entry.isCurrent()) return acpErr.conversationNotFound(input.conversationId);

    const acquired = await entry.acquire();
    if (!acquired.success) return this.mapWakeError(acquired.error);
    const lease = acquired.data;
    try {
      let acceptance;
      if (
        !input.prompt.text.trim() &&
        !input.prompt.hiddenContext?.trim() &&
        !input.prompt.attachments?.length
      )
        return acpErr.invalidState('A prompt needs text or an attachment');
      try {
        acceptance = {
          id: input.promptId,
          onAccepted,
          resolvedAttachments: await Promise.all(
            (input.prompt.attachments ?? []).map((attachment) =>
              this.deps.resolveAttachment(input.conversationId, attachment)
            )
          ),
        };
      } catch (error) {
        return acpErr.promptFailed(toSerializedError(error));
      }
      if (!entry.isCurrent()) return acpErr.conversationNotFound(input.conversationId);
      const preserved = await entry.preserveSession(lease.value);
      if (!preserved.success) return this.mapWakeError(preserved.error);
      if (lease.value.cell.sessionGone) return acpErr.invalidState('The agent session has ended.');
      this.lifecycle.recordInput(input.conversationId);
      if (input.placement === 'queue') {
        const state = lease.value.cell.sessionState;
        if (state.lifecycle !== 'ready' || state.isGenerating || state.queuedPrompts.length > 0) {
          const queued = lease.value.cell.queuePrompt(input.prompt, input.promptId);
          if (!queued.success) return queued;
          onAccepted({ queued: true });
          return ok({ queued: true });
        }
      }
      return await lease.value.cell.prompt(input.prompt, acceptance);
    } finally {
      await lease.release();
    }
  }

  editQueuedPrompt(
    conversationId: string,
    id: string,
    input: SendPromptInput['prompt']
  ): Result<void, AcpEditQueuedPromptError> {
    const retained = this.retained.get(conversationId);
    if (!retained && !this.suspendedIntents.has(conversationId)) {
      return acpErr.conversationNotFound(conversationId);
    }
    const record = this.readyRecord(conversationId);
    return record
      ? record.cell.editQueuedPrompt(id, input)
      : acpErr.invalidState('Prompt is no longer queued');
  }

  removeQueuedPrompt(conversationId: string, id: string): Result<void, AcpDeleteQueuedPromptError> {
    const retained = this.retained.get(conversationId);
    if (!retained && !this.suspendedIntents.has(conversationId)) {
      return acpErr.conversationNotFound(conversationId);
    }
    retained?.forgetReturnedPrompt(id); // a returned prompt the composer has taken back
    const record = this.readyRecord(conversationId);
    return record ? record.cell.removeQueuedPrompt(id) : ok();
  }

  reorderQueue(
    conversationId: string,
    ids: readonly string[]
  ): Result<void, AcpChangeQueuePromptOrderError> {
    const retained = this.retained.get(conversationId);
    if (!retained && !this.suspendedIntents.has(conversationId)) {
      return acpErr.conversationNotFound(conversationId);
    }
    const record = this.readyRecord(conversationId);
    if (record) return record.cell.reorderQueue(ids);
    return ids.length === 0 ? ok() : acpErr.invalidState('Prompt is no longer queued');
  }

  async cancel(
    conversationId: string,
    expectedTurnId?: string | null
  ): Promise<Result<void, AcpCancelTurnError>> {
    const record = this.readyRecord(conversationId);
    if (!record) {
      return expectedTurnId === undefined ? ok() : acpErr.invalidState('Chat session is not ready');
    }
    if (expectedTurnId !== undefined) {
      const current = record.cell.sessionState;
      if (!current.canCancel || current.activeTurnId !== expectedTurnId) return ok();
    }
    // Which children this Stop covers is fixed now, before anything is awaited: the router
    // marks the parent calls reported so far and claims the active children they started.
    // Children whose run becomes known later are checked against that mark by the router.
    const children = this.router.requestStop(this.routeOwner(record), conversationId);
    // Child sessions (subagents) survive a parent cancel, so Stop cancels them too, whatever
    // the parent cancel returns.
    const [result] = await Promise.all([
      record.cell.cancel(),
      this.cancelChildren(record, children),
    ]);
    return result;
  }

  /**
   * Sends `session/cancel` to each child the router claimed for this record. A claim whose
   * cancel failed is released, so a later Stop retries it, but only while the record is
   * still the conversation's current one.
   */
  private async cancelChildren(record: SessionRecord, claims: ChildStopClaim[]): Promise<void> {
    await Promise.all(
      claims.map(async (claim) => {
        const sent = await record.cell.cancelChildSession(claim.childSessionId);
        if (sent || !this.isCurrentRecord(record)) return;
        this.router.releaseChildCancel(this.routeOwner(record), record.input.conversationId, claim);
      })
    );
  }

  private handleChildStopDue(
    conversationId: string,
    connection: AcpConnectionContext,
    claim: ChildStopClaim
  ): void {
    const record = this.recordForCallbacks(conversationId);
    if (!record || !this.isCurrentRecord(record)) return;
    if (this.routeOwner(record) !== routeOwnerId(connection.key, connection.generation)) return;
    void this.cancelChildren(record, [claim]);
  }

  private isCurrentRecord(record: SessionRecord): boolean {
    return !record.disposed && record.conversation.isCurrentRecord(record);
  }

  private routeOwner(record: SessionRecord): string {
    return routeOwnerId(record.processKey, record.processGeneration);
  }

  async stop(conversationId: string, cause = 'user'): Promise<Result<void, never>> {
    const ending = this.retained.get(conversationId);
    // Marking the intent suspended now could write it back after the delete removed it.
    if (!ending && this.deletions.has(conversationId)) return ok();
    const record = cause === 'session-gone' ? ending?.currentRecord() : ending?.readyRecord();
    if (ending && record && (cause === 'process-exited' || cause === 'session-gone')) {
      // The prompt in flight is known unsent only once its request fails: wait for the pipe to
      // close (bounded), then return all of them at once and in order. One found later was in
      // flight, so ahead of the others.
      if (cause === 'process-exited') await record.cell.settlePendingSend(UNSENT_SETTLE_MS);
      const taken = record.cell.takeUnsentPrompts((late) =>
        ending.returnPrompts(late, taken[0]?.id)
      );
      ending.returnPrompts(taken);
    }
    await this.evict(conversationId, { cause, intent: 'suspend' });
    const entry = this.retained.get(conversationId);
    entry?.suspend();
    return ok();
  }

  kill(conversationId: string): Promise<Result<void, AcpTerminateError>> {
    for (const start of this.waitingStarts) {
      if (start.conversationId === conversationId) start.deleted = true;
    }
    const pending = this.deletions.get(conversationId);
    if (pending) return pending;
    const deletion = this.deleteConversation(conversationId).finally(() =>
      this.deletions.delete(conversationId)
    );
    this.deletions.set(conversationId, deletion);
    return deletion;
  }

  private async deleteConversation(
    conversationId: string
  ): Promise<Result<void, AcpTerminateError>> {
    const entry = this.retained.get(conversationId);
    if (entry) {
      this.removeSuspendedIntentEntry(conversationId);
      const materializingRecord =
        entry.state === 'materializing' ? entry.currentRecord() : undefined;
      entry.kill();
      if (materializingRecord) await entry.interrupt(materializingRecord);
      await entry.waitForEviction();
      await entry.runEviction(() =>
        this.lifecycle.evict(conversationId, { cause: 'user', intent: 'remove' })
      );
      await entry.forceRemove('conversation killed');
      await this.settleIntentWrites(conversationId);
      this.removeHandle(entry);
      this.forgetDeleted(conversationId);
      return ok();
    }

    // Until reconcile has finished, a stored conversation may not be indexed yet.
    const stored = this.suspendedIntents.has(conversationId) || this.reconciles.size > 0;
    await this.lifecycle.evict(conversationId, {
      cause: 'user',
      intent: stored ? 'keep' : 'remove',
    });
    await this.settleIntentWrites(conversationId);
    if (stored) {
      try {
        const removed = await this.deps.intents.remove(conversationId);
        if (!removed.success) {
          this.deps.logger.warn('SessionManager: failed to remove suspended session intent', {
            conversationId,
            error: removed.error,
          });
          return acpErr.intentPersistenceFailed(conversationId, {
            name: 'SessionIntentError',
            message: removed.error.message,
          });
        }
      } catch (error) {
        this.deps.logger.warn('SessionManager: failed to remove suspended session intent', {
          conversationId,
          error: String(error),
        });
        return acpErr.intentPersistenceFailed(conversationId, toSerializedError(error));
      }
    }
    this.forgetDeleted(conversationId);
    return ok();
  }

  /** Called once the intent is gone: no reconcile that read it earlier may bring it back. */
  private forgetDeleted(conversationId: string): void {
    for (const deleted of this.reconciles) deleted.add(conversationId);
    this.removeSuspendedIntentEntry(conversationId);
  }

  /** Waits for the writes already queued for this conversation's intent. */
  private async settleIntentWrites(conversationId: string): Promise<void> {
    await this.sanitizations.get(conversationId);
    await this.lifecycle.persistIntent(conversationId, () => null);
  }

  resolvePermission(
    conversationId: string,
    requestId: string,
    optionId: string
  ): Result<void, AcpResolvePermissionError> {
    const retained = this.retained.get(conversationId);
    if (!retained && !this.suspendedIntents.has(conversationId)) {
      return acpErr.conversationNotFound(conversationId);
    }
    const record = this.readyRecord(conversationId);
    return record ? record.cell.resolvePermission(requestId, optionId) : ok();
  }

  async setOption(
    conversationId: string,
    configId: string,
    value: string | boolean
  ): Promise<Result<AcpSetOptionResult, AcpSetOptionError | AcpWakeFailure>> {
    // Counted from the request, so time spent waiting behind other changes is part of it.
    const deadline = this.clock.now() + OPTION_CHANGE_TIMEOUT_MS;
    const entry = this.retained.get(conversationId);
    if (!entry) return acpErr.conversationNotFound(conversationId);
    await entry.waitForEviction();
    if (!entry.isCurrent()) return acpErr.conversationNotFound(conversationId);
    const reapplyFailures: AcpSetOptionResult['reapplyFailures'] = [];
    if (entry.state === 'active') {
      const result = await entry.trackOptionChange(() =>
        entry.use(async (record) => {
          const change = (id: string, to: string | boolean) =>
            record.cell.setOption(id, to, entry.optionLimits(deadline - this.clock.now()));
          const result = await change(configId, value);
          if (!entry.isCurrent()) return acpErr.conversationNotFound(conversationId);
          if (!result.success) return result;
          entry.updateOption(configId, value);
          entry.saveIntent();
          for (const [id, desired] of Object.entries(entry.descriptor.options ?? {})) {
            if (id === configId) continue;
            const option = record.cell.config.options?.find((item) => item.id === id);
            if (!option || !acceptsProviderValue(option, desired)) {
              record.clearedOptions = { ...record.clearedOptions, [id]: desired };
              entry.updateOption(id, null);
            } else if (option.currentValue !== desired) {
              const applied = await change(id, desired);
              if (!applied.success) reapplyFailures.push({ configId: id, error: applied.error });
            }
          }
          return result;
        })
      );
      if (!result.success) {
        if (isUnambiguousStartError(result.error)) return this.mapWakeError(result.error);
        return result as Result<AcpSetOptionResult, AcpSetOptionError>;
      }
    } else {
      entry.updateOption(configId, value);
      entry.saveIntent();
    }
    if (!entry.isCurrent()) return acpErr.conversationNotFound(conversationId);
    return ok({ reapplyFailures });
  }

  exportParsedTranscript(conversationId: string): Result<string, AcpExportTranscriptError> {
    const record = this.readyRecord(conversationId);
    return record
      ? ok(record.cell.exportParsedTranscript())
      : acpErr.conversationNotFound(conversationId);
  }

  exportRawAcpLog(conversationId: string): Result<string, AcpExportRawLogError> {
    const record = this.readyRecord(conversationId);
    return record ? ok(record.cell.exportRawLog()) : acpErr.conversationNotFound(conversationId);
  }

  getHistory(
    conversationId: string,
    before?: number,
    limit = 50,
    subagentSessionId?: string
  ): HistoryPage {
    const entry = this.retained.get(conversationId);
    const record = entry?.readyRecord();
    if (record?.cell.sessionState.transcript === null) return { kind: 'unavailable' };
    const transcript =
      subagentSessionId === undefined
        ? (record?.cell.finalHistory ?? record?.cell.transcript ?? entry?.suspendedHistory)
        : record?.cell.subagents.get(subagentSessionId);
    if (!transcript) return { kind: 'unavailable' };
    const turns = transcript.history;
    const filtered = before === undefined ? turns : turns.filter((turn) => turn.seq < before);
    const page = [...filtered].sort((a, b) => b.seq - a.seq).slice(0, limit);
    const nextCursor = page.length === limit ? page.at(-1)!.seq : null;
    return {
      kind: 'available',
      turns: page.reverse(),
      nextCursor,
      position: transcript.position,
      coverage: { fromSeq: nextCursor, beforeSeq: before ?? null },
    };
  }

  getSessionState(conversationId: string): SessionState {
    const retained = this.retained.get(conversationId)?.sessionState();
    if (retained) return retained;
    const indexed = this.suspendedIntents.get(conversationId);
    if (!indexed) return closedSessionState;
    return indexed.heldPrompts.length > 0
      ? { ...suspendedSessionState, returnedPrompts: [...indexed.heldPrompts] }
      : suspendedSessionState;
  }

  getLiveModels(conversationId: string): SessionLiveModels | null {
    return this.retained.get(conversationId)?.projection ?? null;
  }

  syncTerminals(conversationId: string): void {
    const record = this.recordForCallbacks(conversationId);
    if (record) record.conversation.syncRecord(record);
  }

  private handleSessionUpdate(
    conversationId: string,
    connection: AcpConnectionContext,
    params: SessionNotification,
    event: NormalizedEvent
  ): void {
    const record = this.recordForCallbacks(conversationId);
    if (!record) return;
    this.lifecycle.recordOutput(conversationId);
    // A conversation's session id is only what its own new or load gave it: an update on
    // another id never re-points it (#3602).
    if (record.cell.acpSessionId !== params.sessionId) {
      this.deps.logger.warn('SessionManager: dropped update for another session', {
        conversationId,
        sessionId: params.sessionId,
        processOwner: routeOwnerId(connection.key, connection.generation),
      });
      return;
    }
    record.cell.recordRaw({
      kind: 'session_update',
      sessionId: params.sessionId,
      update: params.update,
    });
    this.applyRawMeta(record.cell, params.update);
    record.cell.push(event);
    record.conversation.syncRecord(record);
  }

  private handleChildSessionUpdate(
    conversationId: string,
    childSessionId: string,
    params: SessionNotification,
    event: NormalizedEvent
  ): void {
    const record = this.recordForCallbacks(conversationId);
    if (!record) return;
    this.lifecycle.recordOutput(conversationId);
    record.cell.recordRaw({
      kind: 'session_update',
      sessionId: params.sessionId,
      update: params.update,
    });
    record.cell.pushSubagent(childSessionId, event);
  }

  private handlePermissionRequest(
    conversationId: string,
    _connection: AcpConnectionContext,
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    const record = this.recordForCallbacks(conversationId);
    if (!record) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    this.lifecycle.recordOutput(conversationId);
    const response = record.cell.requestPermission(params);
    record.conversation.syncRecord(record);
    return response;
  }

  private handleCreateTerminal(
    conversationId: string,
    connection: AcpConnectionContext,
    params: CreateTerminalRequest
  ): Promise<CreateTerminalResponse> {
    return this.ports.terminals.createTerminal(
      conversationId,
      connection.cwd,
      connection.env,
      connection.explicitEnv,
      params,
      connection.terminalCommand?.(params)
    );
  }

  onProcessClosed(processKey: string, processGeneration: number, exitCode: number | null): void {
    this.router.invalidate(routeOwnerId(processKey, processGeneration));
    const records = new Set(
      [...this.retained.values()]
        .map((entry) => entry.currentRecord())
        .filter((record): record is SessionRecord => record !== undefined)
    );
    for (const record of records) {
      if (
        record.processKey !== processKey ||
        record.processGeneration !== processGeneration ||
        record.disposed
      ) {
        continue;
      }
      record.connectionLeaseState.release = false;
      // Its `closed` effect ends the session (onRecordClosed → stop).
      record.cell.processClosed(exitCode);
    }
  }

  async dispose(): Promise<void> {
    this.lifecycle.dispose();
    // Queued intent writes build their payload from the live handle, which stops answering once
    // disposed. Settle them first, or a write queued just before the app quits (the prompts the
    // runtime still holds) silently writes nothing. The final drain still covers writes that
    // teardown itself enqueues.
    await this.lifecycle.drainIntents();
    const entries = [...this.retained.values()];
    await Promise.all(entries.map((entry) => entry.dispose()));
    for (const entry of entries) this.removeHandle(entry);
    this.suspendedIntents.clear();
    await this.lifecycle.drainIntents();
    await Promise.all([
      this.sessionHost.dispose(),
      this.sessionsHost.dispose(),
      this.subagentHost.dispose(),
    ]);
  }

  async reconcile(): Promise<void> {
    const run = this.reconcileNow();
    if (!this.initialReconcilePromise) {
      this.initialReconcilePromise = run;
    }
    return run;
  }

  private async reconcileNow(): Promise<void> {
    const deleted = new Set<string>();
    this.reconciles.add(deleted);
    try {
      await this.restoreSuspendedIntents(deleted);
    } finally {
      this.reconciles.delete(deleted);
    }
  }

  private async restoreSuspendedIntents(deleted: ReadonlySet<string>): Promise<void> {
    const listed = await this.deps.intents.list();
    if (listed.success) {
      const suspended = new Map<string, SuspendedIntentEntry>();
      for (const intent of listed.data) {
        if (this.retained.has(intent.conversationId)) continue;
        const indexed = this.parseIntent(intent);
        if (!indexed) continue;
        suspended.set(intent.conversationId, indexed);
        await this.sanitizeListedIntent(intent, indexed, deleted);
      }
      this.suspendedIntents.clear();
      for (const [conversationId, entry] of suspended) {
        // The list is as old as the first read: skip what was deleted or opened since.
        if (deleted.has(conversationId) || this.retained.has(conversationId)) continue;
        this.suspendedIntents.set(conversationId, entry);
      }
      this.listProjector.replaceSuspendedIntents(
        [...this.suspendedIntents.values()].map((entry) => entry.summary)
      );
    } else {
      this.deps.logger.warn('SessionManager: failed to restore suspended session intents', {
        error: listed.error,
      });
    }
  }

  private waitForInitialReconcile(): Promise<void> {
    return this.initialReconcilePromise?.catch(() => {}) ?? Promise.resolve();
  }

  /**
   * Runs `open`, which gets or creates the handle, once what must finish before it has finished.
   * Fails if a delete came first; a delete from then on finds the handle.
   */
  private async openConversation<T>(
    conversationId: string,
    open: () => T
  ): Promise<Result<T, AcpStartError>> {
    const start = { conversationId, deleted: this.deletions.has(conversationId) };
    this.waitingStarts.add(start);
    try {
      await this.waitForInitialReconcile();
      while (!start.deleted) {
        const pending =
          this.sanitizations.get(conversationId) ??
          this.retained.get(conversationId)?.pendingEviction();
        if (!pending) return ok(open());
        await pending;
      }
      return acpErr.invalidState('ACP conversation was deleted while starting');
    } finally {
      this.waitingStarts.delete(start);
    }
  }

  /** Deterministic lifecycle sweep seam used by runtime tests. */
  sweepNow(): Promise<void> {
    return this.lifecycle.sweepNow();
  }

  /** Snapshot-style inspection seam for lifecycle ownership and leak assertions. */
  inspect(): SessionManagerInspection {
    const retained = [...this.retained.keys()];
    const indexedSuspended = [...this.suspendedIntents.keys()];
    const running: string[] = [];
    const materializing: string[] = [];
    const pendingEvictions: string[] = [];
    for (const [conversationId, entry] of this.retained) {
      if (entry.hasActivation()) running.push(conversationId);
      if (entry.state === 'materializing') materializing.push(conversationId);
      if (entry.pendingEviction()) pendingEvictions.push(conversationId);
    }
    return { retained, indexedSuspended, running, materializing, pendingEvictions };
  }

  private evict(conversationId: string, options: EvictOptions): Promise<void> {
    const entry = this.retained.get(conversationId);
    return entry
      ? entry.runEviction(() => this.lifecycle.evict(conversationId, options))
      : this.lifecycle.evict(conversationId, options);
  }

  private syncSessionActivity(conversationId: string, activity: ActivityFields): void {
    this.listProjector.syncActivity(conversationId, activity);
  }

  private lifecycleSnapshot(conversationId: string): SessionSnapshotJudgment | null {
    const record = this.readyRecord(conversationId);
    if (!record) return null;
    const state = record.cell.sessionState;
    return {
      running: true,
      busy:
        state.isGenerating ||
        state.pendingPermissions.length > 0 ||
        state.queuedPrompts.length > 0 ||
        state.backgroundAgentCount > 0 ||
        record.conversation.isChangingOption,
    };
  }

  private createHandle(
    input: AcpStartInput,
    options: {
      suspended: boolean;
      consumed?: boolean;
      everMaterialized?: boolean;
      retained?: RetainedPresentation;
      unstarted?: boolean;
      heldPrompts?: readonly QueuedPrompt[];
    } = { suspended: false }
  ): ConversationHandle {
    const projection = this.sessionHost.models(input.conversationId);
    const releaseProjection = this.sessionHost.models.retain(input.conversationId);
    const entry = new ConversationHandle(
      {
        projection,
        releaseProjection,
        listProjector: this.listProjector,
        terminals: this.terminals,
        saveIntent: (suspendedCause) =>
          this.lifecycle.saveIntent(input.conversationId, suspendedCause),
        onHeldPromptsPersistError: (error) =>
          this.deps.logger.warn('SessionManager: failed to persist held prompts', {
            conversationId: input.conversationId,
            error: String(error),
          }),
        persistIntent: (prepare) => this.lifecycle.persistIntent(input.conversationId, prepare),
        materialize: (scope) => this.startActivation(entry, scope),
        interruptRecord: (record) => this.interruptRecord(record),
        onActivated: (record) => {
          this.lifecycle.started(input.conversationId, {
            conversationId: input.conversationId,
            providerSessionId: record.cell.acpSessionId,
            resumeOutcome: record.resumeOutcome,
          });
          // A load replays subagents before the conversation is active, when they read as
          // missing; views opened by then get their state now.
          for (const sessionId of record.cell.subagents.observedSessionIds()) {
            this.publishSubagent(input.conversationId, sessionId);
          }
        },
        activationDrainTimeoutMs:
          this.deps.lifecycle?.activationDrainTimeoutMs ?? DEFAULT_ACTIVATION_DRAIN_TIMEOUT_MS,
        onLeaseDrainTimeout: ({ leaseCount, timeoutMs }) => {
          this.deps.logger.warn('SessionManager: activation lease drain timed out', {
            conversationId: input.conversationId,
            leakedLeases: leaseCount,
            timeoutMs,
          });
        },
        onActivationObserverError: (error) => {
          this.deps.logger.warn('SessionManager: activation state observer failed', {
            conversationId: input.conversationId,
            error: String(error),
          });
        },
        now: () => this.clock.now(),
        clock: this.clock,
        isConnectionCurrent: (record) => {
          const connection = this.connections.peek({
            providerId: record.input.providerId,
            cwd: record.input.cwd,
            env: record.input.env,
          });
          return connection?.generation === record.processGeneration;
        },
      },
      input,
      options.consumed ?? !input.initialQueue?.length,
      options.everMaterialized ?? (options.suspended || input.sessionId !== null),
      options.retained,
      options.unstarted,
      options.heldPrompts
    );
    this.retained.set(input.conversationId, entry);
    if (options.suspended) entry.initializeSuspended();
    this.removeSuspendedIntentEntry(input.conversationId);
    return entry;
  }

  private parseIntent(intent: SessionIntent): SuspendedIntentEntry | null {
    const parsed = persistedIntentV1Schema.safeParse(intent.payload);
    if (!parsed.success) return null;
    const { configured, presentation, providerId, cwd, sessionId } = parsed.data;
    const descriptor: AcpStartInput = {
      conversationId: intent.conversationId,
      providerId,
      cwd,
      sessionId: intent.sessionId ?? sessionId,
      options: configured.options,
    };
    return {
      // Older intents provide no evidence that the initial queue is safe to retry.
      initialQueueConsumed: parsed.data.initialQueueConsumed !== false,
      unstarted:
        descriptor.sessionId === null ||
        (parsed.data.unstarted === true && descriptor.sessionId === parsed.data.sessionId),
      // Persisted held prompts carry only what the composer restores. Rebuild the runtime
      // QueuedPrompt timestamps the live model expects from the intent's own write time.
      heldPrompts: (parsed.data.heldPrompts ?? []).map((prompt) => ({
        ...prompt,
        createdAt: intent.updatedAt,
        updatedAt: intent.updatedAt,
      })),
      descriptor,
      retained: { ...presentation, configured },
      summary: {
        conversationId: intent.conversationId,
        providerId: descriptor.providerId,
        cwd: descriptor.cwd,
        updatedAt: intent.updatedAt,
      },
    };
  }

  private getOrRestoreHandle(conversationId: string): ConversationHandle | null {
    const existing = this.retained.get(conversationId);
    if (existing) return existing;
    const indexed = this.suspendedIntents.get(conversationId);
    if (!indexed) return null;
    return this.createHandle(indexed.descriptor, {
      suspended: true,
      consumed: indexed.initialQueueConsumed,
      everMaterialized: indexed.descriptor.sessionId !== null,
      retained: indexed.retained,
      unstarted: indexed.unstarted,
      heldPrompts: indexed.heldPrompts,
    });
  }

  private removeSuspendedIntentEntry(conversationId: string): void {
    if (!this.suspendedIntents.delete(conversationId)) return;
    this.listProjector.removeSuspendedIntent(conversationId);
  }

  private activeIntentPayload(conversationId: string) {
    return this.retained.get(conversationId)?.intentPayload() ?? null;
  }

  /** Rewrites a listed intent unless the conversation was deleted or opened since it was read. */
  private async sanitizeListedIntent(
    intent: SessionIntent,
    indexed: SuspendedIntentEntry,
    deleted: ReadonlySet<string>
  ): Promise<void> {
    const { conversationId } = intent;
    // Another reconcile may be writing it.
    while (this.sanitizations.has(conversationId)) await this.sanitizations.get(conversationId);
    if (
      deleted.has(conversationId) ||
      this.deletions.has(conversationId) ||
      this.retained.has(conversationId)
    ) {
      return;
    }
    const write = this.sanitizeIntent(intent, indexed).finally(() =>
      this.sanitizations.delete(conversationId)
    );
    this.sanitizations.set(conversationId, write);
    await write;
  }

  private async sanitizeIntent(
    intent: SessionIntent,
    indexed: SuspendedIntentEntry
  ): Promise<void> {
    const payload = buildPersistedIntentPayload({
      descriptor: indexed.descriptor,
      retained: indexed.retained,
      unstarted: indexed.unstarted,
      initialQueueConsumed: indexed.initialQueueConsumed,
      heldPrompts: indexed.heldPrompts,
    });
    if (
      intent.status === 'suspended' &&
      JSON.stringify(intent.payload) === JSON.stringify(payload)
    ) {
      return;
    }
    try {
      const saved = await this.deps.intents.saveActive({
        conversationId: intent.conversationId,
        payload,
        sessionId: indexed.descriptor.sessionId,
      });
      if (!saved.success) throw new Error(saved.error.message);
      const suspended = await this.deps.intents.markSuspended(
        intent.conversationId,
        intent.suspendedCause ?? 'worker-restart'
      );
      if (!suspended.success) throw new Error(suspended.error.message);
    } catch (error) {
      this.deps.logger.warn('SessionManager: failed to sanitize persisted ACP intent', {
        conversationId: intent.conversationId,
        error: String(error),
      });
    }
  }

  /**
   * A subagent as a read-only session: its transcript position and whether its run is open.
   * Undefined while the conversation is not active, replaying, or has no such subagent.
   */
  private subagentSnapshot(
    conversationId: string,
    sessionId: string
  ): SubagentSnapshot | undefined {
    const record = this.readyRecord(conversationId);
    if (!record || record.cell.sessionState.transcript === null) return undefined;
    const transcript = record.cell.subagents.get(sessionId);
    const info = record.cell.subagents.row(record.cell.transcript, sessionId);
    if (!transcript) {
      const config = record.cell.subagents.droppedConfig(sessionId);
      // The child still belongs to this ready session; only its history is unavailable.
      return config
        ? { state: { ...closedSessionState, lifecycle: 'ready' }, config, info }
        : undefined;
    }
    const working = transcript.activeTurn !== null;
    return {
      state: {
        ...closedSessionState,
        lifecycle: 'ready',
        activeTurnId: transcript.activeTurn?.id ?? null,
        transcript: transcript.snapshot,
        agentTurnActive: working,
        isGenerating: working,
      },
      config: transcript.config,
      info,
    };
  }

  /** Open subagent views keep their content but no longer show work in progress. */
  private closeSubagents(
    conversationId: string,
    subagents: ReturnType<SessionCell['subagentFinalSnapshots']>
  ): void {
    for (const { sessionId, row, config } of subagents) {
      const model = this.subagentHost.models.peekMember(
        subagentModelKey(conversationId, sessionId)
      );
      if (!model) continue;
      model.state.set(closedSessionState);
      model.config.set(config);
      model.info.set(row);
    }
  }

  private publishSubagent(conversationId: string, sessionId: string): void {
    const model = this.subagentHost.models.peekMember(subagentModelKey(conversationId, sessionId));
    if (!model) return;
    const snapshot = this.subagentSnapshot(conversationId, sessionId);
    model.state.set(snapshot?.state);
    model.config.set(snapshot?.config);
    model.info.set(snapshot?.info);
  }

  private readyRecord(conversationId: string): SessionRecord | undefined {
    return this.retained.get(conversationId)?.readyRecord();
  }

  private getChatHistory(conversationId: string): AcpChatHistory {
    return this.readyRecord(conversationId)?.cell.history() ?? { committed: [], active: null };
  }

  private recordForCallbacks(conversationId: string): SessionRecord | undefined {
    return this.retained.get(conversationId)?.currentRecord();
  }

  private *runningConversationIds(): IterableIterator<string> {
    for (const [conversationId, entry] of this.retained) {
      if (entry.hasActivation()) yield conversationId;
    }
  }

  private removeHandle(entry: ConversationHandle): void {
    if (!entry.deleted && !entry.disposed) {
      throw new Error('SessionManager: conversation handle removed before kill or disposal');
    }
    if (this.retained.get(entry.conversationId) === entry) {
      this.retained.delete(entry.conversationId);
    }
  }

  private async interruptRecord(record: SessionRecord): Promise<void> {
    if (record.cell.sessionGone) {
      // The parent no longer exists. Waiting for its close RPC to succeed could block
      // every subsequent restore on this healthy, possibly shared connection.
      const children = this.router.requestStop(
        this.routeOwner(record),
        record.input.conversationId
      );
      void this.cancelChildren(record, children);
      return;
    }
    void record.cell
      .cancel()
      .then((result) => {
        if (result.success) return;
        this.deps.logger.warn('SessionManager: failed to cancel session during teardown', {
          conversationId: record.input.conversationId,
          error: result.error,
        });
      })
      .catch((error) => {
        this.deps.logger.warn('SessionManager: failed to cancel session during teardown', {
          conversationId: record.input.conversationId,
          error: String(error),
        });
      });
    try {
      await record.cell.closeSession();
    } catch (error) {
      this.deps.logger.warn('SessionManager: failed to close provider session during teardown', {
        conversationId: record.input.conversationId,
        error: String(error),
      });
      throw error;
    }
  }

  private async teardownRecord(record: SessionRecord): Promise<void> {
    if (record.disposed) return;
    record.disposed = true;
    const subagents = record.cell.subagentFinalSnapshots();
    record.cell.dispose();
    this.closeSubagents(record.input.conversationId, subagents);
    record.machineStateBinding.dispose();
    const behavior = this.deps.agentHost.resolveAcp(record.input.providerId)?.behavior;
    if (record.cell.acpSessionId) behavior?.forgetSession?.(record.cell.acpSessionId);
    behavior?.forgetSession?.(record.input.conversationId);
    this.router.unregister(
      routeOwnerId(record.processKey, record.processGeneration),
      record.input.conversationId
    );
    record.conversation.clearRecord(record);
    await this.terminals.disposeConversation(record.input.conversationId);
  }

  private mapWakeError<E>(error: ActivationStartError): Result<never, E | AcpWakeFailure> {
    if (error.type === 'conversation_not_found') return err(error) as Result<never, E>;
    return err({ kind: 'wake-failed', error });
  }

  private applyRawMeta(cell: SessionCell, update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case 'config_option_update':
        cell.applySessionMeta({ configOptions: update.configOptions });
        break;
      default:
        break;
    }
  }
}

function isUnambiguousStartError(error: unknown): error is ActivationStartError {
  if (typeof error !== 'object' || error === null || !('type' in error)) return false;
  return ACP_UNAMBIGUOUS_START_ERROR_TYPES.includes(
    String(error.type) as (typeof ACP_UNAMBIGUOUS_START_ERROR_TYPES)[number]
  );
}

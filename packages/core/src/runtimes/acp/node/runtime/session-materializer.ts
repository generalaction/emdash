import type { LoadSessionRequest, NewSessionRequest } from '@agentclientprotocol/sdk';
import type { Result } from '@emdash/shared';
import { toSerializedError } from '@emdash/shared';
import { acquireResourceAsResult } from '@emdash/shared/concurrency';
import type { Scope } from '@emdash/shared/concurrency';
import { redactSecrets, type Logger } from '@emdash/shared/logger';
import type { AcpStartError, ConversationNotFoundError } from '#runtimes/acp/api';
import { acpErr } from '#runtimes/acp/api';
import { acceptsProviderValue } from '#runtimes/acp/api/models/config';
import {
  isAcpConnectionError,
  type AcpConnectionEntry,
  type AcpConnectionKey,
  type AcpConnectionSource,
} from '#runtimes/acp/node/connection/source';
import { SessionCell } from '#runtimes/acp/node/session/cell';
import type { SessionCellCallbacks } from '#runtimes/acp/node/session/cell-deps';
import type { IAcpBehavior } from '#services/agent-plugins/api/plugins';
import type { ConversationHandle } from './conversation-handle';
import type { ConnectionLeaseState, SessionRecord } from './conversation-types';
import { registrationsToAcpMcpServers, summarizeAcpMcpServers } from './mcp-servers';
import { routeOwnerId, type PendingNewSession, type SessionRouter } from './session-router';
import type { AcpRuntimeDeps, AcpStartInput } from './types';

/**
 * A `session/load` or `session/new` the agent has not answered by then fails (with Retry), and
 * the agent process is replaced: the request keeps the process's handshake until it settles,
 * so a hung agent would otherwise block every chat of the task.
 */
export const HANDSHAKE_REQUEST_TIMEOUT_MS = 60_000;

const SUBAGENT_SESSION_GIVEN =
  'The agent gave this conversation the session of one of its subagents.';

export type MaterializationStartError = AcpStartError | ConversationNotFoundError;

export type MaterializedSession = {
  record: SessionRecord;
  unstarted: boolean;
};

export interface SessionMaterializerCallbacks {
  isCurrent(entry: ConversationHandle, epoch: number): boolean;
  onRecordCreated(record: SessionRecord, scope: Scope): void;
  onRecordChanged(record: SessionRecord): void;
  /** The transcript of subagent `sessionId` of the record's conversation changed. */
  onSubagentChanged(record: SessionRecord, sessionId: string): void;
  onRecordClosed(record: SessionRecord): void;
  discardRecord(record: SessionRecord): Promise<void>;
  /** False when the id is already a subagent's session; the router keeps it with that. */
  registerRoute(processOwner: string, acpSessionId: string, conversationId: string): boolean;
  /** The returned `end` lists the ids the load saw that no route or child claimed. */
  beginLoad(
    processOwner: string,
    acpSessionId: string,
    conversationId: string
  ): () => readonly string[];
  beginNew(processOwner: string): PendingNewSession;
  /** Late traffic on `acpSessionId` (an aborted or failed request's session) is dropped. */
  abandon(processOwner: string, acpSessionId: string): void;
  /** Ends `connection`'s agent process as if it had exited (it hung on a handshake). */
  replaceProcess(key: AcpConnectionKey, connection: AcpConnectionEntry): void;
  childTranscriptRoute?: SessionRouter['childTranscriptRoute'];
}

export class SessionMaterializer {
  private readonly handshakeTails = new Map<string, Promise<void>>();
  /** Per process owner: aborted when its agent is replaced, releasing everyone waiting on it. */
  private readonly ownerGone = new Map<string, AbortController>();

  constructor(
    private readonly deps: Pick<AcpRuntimeDeps, 'agentHost' | 'resolveAttachment'> & {
      logger: Logger;
    },
    private readonly connections: AcpConnectionSource,
    private readonly callbacks: SessionMaterializerCallbacks
  ) {}

  async materialize(
    entry: ConversationHandle,
    input: AcpStartInput,
    epoch: number,
    scope: Scope,
    signal: AbortSignal
  ): Promise<Result<MaterializedSession, MaterializationStartError>> {
    const binding = this.deps.agentHost.resolveAcp(input.providerId);
    if (!binding) return acpErr.providerUnsupported(input.providerId);

    const connectionKey: AcpConnectionKey = {
      providerId: input.providerId,
      cwd: input.cwd,
      env: input.env,
    };
    const acquire = await acquireResourceAsResult(
      this.connections,
      connectionKey,
      isAcpConnectionError
    );
    if (!acquire.success) return acquire;

    const acquired = acquire.data;
    const connectionLeaseState: ConnectionLeaseState = { release: true };
    scope.add(async () => {
      if (connectionLeaseState.release) await acquired.release();
    });
    if (!this.callbacks.isCurrent(entry, epoch)) {
      return acpErr.conversationNotFound(entry.conversationId);
    }

    const connection = acquired.value;
    const mcpServers = await this.resolveSessionMcpServers(input, connection);
    const mcpServerSummary = summarizeAcpMcpServers(mcpServers);
    const processOwner = routeOwnerId(connection.key, connection.generation);
    let record: SessionRecord | null = null;
    let resumeOutcome: SessionRecord['resumeOutcome'] =
      entry.isStartingFresh && entry.descriptor.sessionId !== null ? 'replaced-by-new' : null;
    let unstarted = true;

    try {
      if (input.sessionId && (!connection.supportsLoadSession || !connection.agent.loadSession)) {
        return acpErr.invalidState(
          'This provider cannot restore the existing conversation. Its saved session has been preserved.'
        );
      }
      if (input.sessionId && connection.supportsLoadSession && connection.agent.loadSession) {
        let releaseHandshake: () => void;
        try {
          releaseHandshake = await this.acquireHandshake(processOwner, signal);
        } catch {
          // The agent hung and was replaced while this waited: start over on the new process.
          if (this.gone(processOwner).aborted && !signal.aborted) {
            return this.materialize(entry, input, epoch, scope, signal);
          }
          return acpErr.conversationNotFound(entry.conversationId);
        }
        record = this.createRecord(
          entry,
          input,
          connection,
          connectionLeaseState,
          input.sessionId,
          epoch,
          scope
        );
        const wasUntouched = entry.canStartFresh;
        let loaded = false;
        let replaceUntouched = false;
        let endLoad: () => readonly string[] = () => [];
        let request: Promise<unknown> | undefined;
        try {
          if (wasUntouched) {
            const preserved = await entry.preserveSession(record);
            if (!preserved.success) return preserved;
          }
          endLoad = this.callbacks.beginLoad(processOwner, input.sessionId, input.conversationId);
          record.cell.beginReplay();
          const loading = connection.agent.loadSession(
            this.buildLoadSessionRequest(input.cwd, input.sessionId, mcpServers)
          );
          request = loading;
          const response = await handshakeRequest(loading, signal, 'session/load', () =>
            this.replaceProcess(connectionKey, connection, processOwner)
          );
          if (!this.callbacks.isCurrent(entry, epoch) || record.disposed) {
            return acpErr.conversationNotFound(entry.conversationId);
          }
          // ACP replays a load on the requested id. Traffic on an id nobody claimed means the
          // agent replayed elsewhere: fail visibly rather than show an empty chat (#3602).
          const elsewhere = endLoad();
          if (elsewhere.length > 0) {
            throw new Error(
              `The agent replayed it under another session id (${elsewhere.join(', ')}).`
            );
          }
          record.cell.applySessionLoaded({
            configOptions: response.configOptions,
          });
          await this.applyDesiredConfiguration(record, entry, {
            defaults: binding.behavior.newSessionDefaults,
            fresh: false,
          });
          const history = record.cell.history();
          unstarted = wasUntouched && history.committed.length === 0 && !history.active;
          loaded = true;
          resumeOutcome = 'loaded';
        } catch (error) {
          if (!this.callbacks.isCurrent(entry, epoch)) {
            return acpErr.conversationNotFound(entry.conversationId);
          }
          const history = record.cell.history();
          if (isAuthRequiredError(error)) throw error;
          this.deps.logger.warn('SessionMaterializer: failed to restore existing session', {
            providerId: input.providerId,
            conversationId: input.conversationId,
            sessionId: input.sessionId,
            operation: 'loadSession',
            error: toSerializedError(error),
            ...providerErrorDetails(error),
          });
          if (isSessionNotFound(error, input.sessionId, binding.behavior.isSessionNotFound)) {
            if (!wasUntouched || history.committed.length > 0 || history.active) {
              return acpErr.sessionNotFound();
            }
            replaceUntouched = true;
          } else {
            return acpErr.invalidState(restoreFailedMessage(error));
          }
        } finally {
          endLoad();
          if (!loaded) {
            await this.callbacks.discardRecord(record);
            this.callbacks.abandon(processOwner, input.sessionId);
          }
          // Held until the agent answers (or its process ends): never two handshakes at once.
          if (request) void request.then(releaseHandshake, releaseHandshake);
          else releaseHandshake();
        }
        if (replaceUntouched) {
          record = null;
          resumeOutcome = 'replaced-by-new';
        }
      }

      if (!record) {
        // Under the same handshake as loads, so no load is in flight while the agent sends
        // the new session's first updates; the router holds those until the id is claimed.
        let releaseHandshake: () => void;
        try {
          releaseHandshake = await this.acquireHandshake(processOwner, signal);
        } catch {
          // The agent hung and was replaced while this waited: start over on the new process.
          if (this.gone(processOwner).aborted && !signal.aborted) {
            return this.materialize(entry, input, epoch, scope, signal);
          }
          return acpErr.conversationNotFound(entry.conversationId);
        }
        const pending = this.callbacks.beginNew(processOwner);
        const creating = connection.agent.newSession(
          this.buildNewSessionRequest(input.cwd, mcpServers)
        );
        let claimed = false;
        // A session the caller did not take (abort, timeout) is fenced off once the agent names it.
        void creating.then(
          ({ sessionId }) => {
            if (!claimed) this.callbacks.abandon(processOwner, sessionId);
          },
          () => {}
        );
        try {
          let response;
          try {
            response = await handshakeRequest(creating, signal, 'session/new', () =>
              this.replaceProcess(connectionKey, connection, processOwner)
            );
          } catch (error) {
            if (!this.callbacks.isCurrent(entry, epoch)) {
              return acpErr.conversationNotFound(entry.conversationId);
            }
            if (isAuthRequiredError(error)) throw error;
            return acpErr.newSessionFailed(toSerializedError(error));
          }
          if (!this.callbacks.isCurrent(entry, epoch)) {
            return acpErr.conversationNotFound(entry.conversationId);
          }
          record = this.createRecord(
            entry,
            input,
            connection,
            connectionLeaseState,
            response.sessionId,
            epoch,
            scope
          );
          record.cell.applySessionMeta({
            configOptions: response.configOptions,
          });
          claimed = true;
          if (!pending.claim(response.sessionId, input.conversationId)) {
            await this.callbacks.discardRecord(record);
            return acpErr.invalidState(SUBAGENT_SESSION_GIVEN);
          }
        } finally {
          pending.end();
          void creating.then(releaseHandshake, releaseHandshake);
        }
        await this.applyDesiredConfiguration(record, entry, {
          defaults: binding.behavior.newSessionDefaults,
          fresh: true,
        });
      }

      if (!this.callbacks.isCurrent(entry, epoch) || record.disposed) {
        return acpErr.conversationNotFound(entry.conversationId);
      }
      const routed = this.callbacks.registerRoute(
        routeOwnerId(connection.key, connection.generation),
        record.cell.acpSessionId,
        input.conversationId
      );
      if (!routed) {
        await this.callbacks.discardRecord(record);
        return acpErr.invalidState(SUBAGENT_SESSION_GIVEN);
      }
      record.mcpServers = mcpServerSummary;
      record.resumeOutcome = resumeOutcome;
      return { success: true, data: { record, unstarted } };
    } catch (error) {
      if (isAuthRequiredError(error)) return acpErr.authRequired(toSerializedError(error));
      return acpErr.initializeFailed(toSerializedError(error));
    }
  }

  private async acquireHandshake(processOwner: string, signal: AbortSignal): Promise<() => void> {
    const predecessor = this.handshakeTails.get(processOwner) ?? Promise.resolve();
    let releaseCurrent = () => {};
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = predecessor.catch(() => {}).then(() => current);
    this.handshakeTails.set(processOwner, tail);
    try {
      await abortable(
        predecessor.catch(() => {}),
        AbortSignal.any([signal, this.gone(processOwner)])
      );
    } catch (error) {
      releaseCurrent();
      this.cleanupHandshake(processOwner, tail);
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseCurrent();
      this.cleanupHandshake(processOwner, tail);
    };
  }

  private gone(processOwner: string): AbortSignal {
    let gone = this.ownerGone.get(processOwner);
    if (!gone) {
      gone = new AbortController();
      this.ownerGone.set(processOwner, gone);
    }
    return gone.signal;
  }

  /** A handshake request hung: replace the agent; whoever waits on it starts over. */
  private replaceProcess(
    key: AcpConnectionKey,
    connection: AcpConnectionEntry,
    processOwner: string
  ): void {
    if (this.gone(processOwner).aborted) return;
    this.ownerGone.get(processOwner)!.abort(new Error('ACP agent process replaced'));
    this.handshakeTails.delete(processOwner);
    this.callbacks.replaceProcess(key, connection);
  }

  private cleanupHandshake(processOwner: string, tail: Promise<void>): void {
    void tail.then(() => {
      if (this.handshakeTails.get(processOwner) === tail) {
        this.handshakeTails.delete(processOwner);
        if (!this.gone(processOwner).aborted) this.ownerGone.delete(processOwner);
      }
    });
  }

  private createRecord(
    conversation: ConversationHandle,
    input: AcpStartInput,
    connection: AcpConnectionEntry,
    connectionLeaseState: ConnectionLeaseState,
    acpSessionId: string,
    epoch: number,
    scope: Scope
  ): SessionRecord {
    const processOwner = routeOwnerId(connection.key, connection.generation);
    const recordRef: { current?: SessionRecord } = {};
    const callbacks: SessionCellCallbacks = {
      onSessionStateChanged: () => {
        if (recordRef.current) this.callbacks.onRecordChanged(recordRef.current);
      },
      onTranscriptChanged: () => {
        if (recordRef.current) this.callbacks.onRecordChanged(recordRef.current);
      },
      onSubagentTranscriptChanged: (sessionId) => {
        if (recordRef.current) this.callbacks.onSubagentChanged(recordRef.current, sessionId);
      },
      onClosed: () => {
        if (recordRef.current) this.callbacks.onRecordClosed(recordRef.current);
      },
      onSendQueuedPrompt: () => {
        if (recordRef.current) this.callbacks.onRecordChanged(recordRef.current);
      },
    };
    const cell = new SessionCell({
      conversationId: input.conversationId,
      providerId: input.providerId,
      acpSessionId,
      agent: connection.agent,
      resolveAttachment: this.deps.resolveAttachment,
      logger: this.deps.logger,
      childTranscriptRoute: (sessionId) =>
        this.callbacks.childTranscriptRoute?.(processOwner, input.conversationId, sessionId),
      callbacks,
    });
    const record: SessionRecord = {
      conversation,
      epoch,
      input,
      resumeOutcome: null,
      processKey: connection.key,
      processGeneration: connection.generation,
      connectionLeaseState,
      cell,
      mcpServers: [],
      machineStateBinding: {
        dispose: cell.machine.subscribe(() => {
          if (recordRef.current) this.callbacks.onRecordChanged(recordRef.current);
        }),
      },
      disposed: false,
    };
    recordRef.current = record;
    this.callbacks.onRecordCreated(record, scope);
    return record;
  }

  async applyDesiredConfiguration(
    record: SessionRecord,
    entry: ConversationHandle,
    {
      defaults = [],
      fresh = false,
    }: { defaults?: IAcpBehavior['newSessionDefaults']; fresh?: boolean } = {}
  ): Promise<void> {
    // The plugin's safe defaults, for a new session whose conversation has not chosen the
    // option and the agent started at `from`.
    for (const { id, from, to } of defaults) {
      const option = record.cell.config.options?.find((o) => o.id === id);
      if (!option || !acceptsProviderValue(option, to)) continue;
      const chosen = entry.descriptor.options?.[id];
      if (chosen !== undefined && !acceptsProviderValue(option, chosen)) {
        // A saved choice the agent no longer offers becomes the safe value, whatever the agent
        // started in, and is saved as the conversation's choice, so every later resume starts
        // the same way. The loop below applies it.
        entry.updateOption(id, to);
        continue;
      }
      if (!fresh || chosen !== undefined || option.currentValue !== from) continue;
      const applied = await record.cell.setOption(id, to);
      if (!applied.success)
        throw new Error(`Could not apply ${id}: ${JSON.stringify(applied.error)}`);
    }
    let revision: number;
    do {
      revision = entry.desiredRevision;
      const configured = entry.descriptor.options ?? {};
      const ids = Object.keys(configured).sort((a, b) => {
        const options = record.cell.config.options ?? [];
        return (
          Number(options.find((o) => o.id === b)?.category === 'model') -
          Number(options.find((o) => o.id === a)?.category === 'model')
        );
      });
      const cleared: Record<string, string | boolean> = {};
      for (const id of ids) {
        const value = configured[id]!;
        const option = record.cell.config.options?.find((o) => o.id === id);
        if (!option || !acceptsProviderValue(option, value)) {
          if (record.cell.configCatalog.kind === 'ready') cleared[id] = value;
          continue;
        }
        if (option.currentValue === value) continue;
        const applied = await record.cell.setOption(id, value);
        if (!applied.success)
          throw new Error(`Could not apply ${id}: ${JSON.stringify(applied.error)}`);
      }
      record.clearedOptions = cleared;
    } while (entry.desiredRevision !== revision);
  }

  private async resolveSessionMcpServers(
    { providerId, env }: AcpStartInput,
    connection: AcpConnectionEntry
  ) {
    try {
      const result = await this.deps.agentHost.readMcpServers(providerId, env);
      if (!result.success) {
        this.deps.logger.warn('SessionMaterializer: failed to read MCP servers for session', {
          providerId,
          error: 'message' in result.error ? result.error.message : result.error.type,
        });
        return [];
      }
      return registrationsToAcpMcpServers(result.data, connection.mcpCapabilities);
    } catch (error) {
      this.deps.logger.warn('SessionMaterializer: failed to read MCP servers for session', {
        providerId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  private buildNewSessionRequest(
    cwd: string,
    mcpServers: NewSessionRequest['mcpServers']
  ): NewSessionRequest {
    return { cwd, mcpServers };
  }

  private buildLoadSessionRequest(
    cwd: string,
    sessionId: string,
    mcpServers: LoadSessionRequest['mcpServers']
  ): LoadSessionRequest {
    return { cwd, sessionId, mcpServers };
  }
}

function isAuthRequiredError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const value = error as { code?: unknown; cause?: unknown };
  if (value.code === -32000) return true;
  return isAuthRequiredError(value.cause);
}

/**
 * `promise`, given up on abort. Unanswered after HANDSHAKE_REQUEST_TIMEOUT_MS (whether or not
 * the caller still waits) it is `hung`, and a waiting caller gets a timeout error.
 */
function handshakeRequest<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  method: string,
  hung: () => void
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      hung();
      const seconds = HANDSHAKE_REQUEST_TIMEOUT_MS / 1000;
      reject(new Error(`The agent did not answer ${method} within ${seconds} seconds.`));
    }, HANDSHAKE_REQUEST_TIMEOUT_MS);
  });
  const settled = () => clearTimeout(timer);
  void promise.then(settled, settled);
  return abortable(Promise.race([promise, timeout]), signal);
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * A failed restore keeps the agent's own explanation (for example which Claude settings file is
 * invalid), as a failed new session does.
 */
function restoreFailedMessage(error: unknown): string {
  const detail = redactSecrets(toSerializedError(error).message.trim()).slice(0, 2_000);
  const preserved = 'Could not restore this conversation. Its saved session has been preserved.';
  return detail ? `${preserved} ${detail} Retry loading it.` : `${preserved} Retry loading it.`;
}

function providerErrorDetails(error: unknown): { code?: number; providerMessage?: string } {
  if (!error || typeof error !== 'object') return {};
  const code = 'code' in error && typeof error.code === 'number' ? error.code : undefined;
  const data = 'data' in error ? error.data : undefined;
  const message =
    typeof data === 'string'
      ? data
      : data && typeof data === 'object' && 'message' in data && typeof data.message === 'string'
        ? data.message
        : data && typeof data === 'object' && 'details' in data && typeof data.details === 'string'
          ? data.details
          : undefined;
  return {
    ...(code !== undefined && { code }),
    ...(message !== undefined && { providerMessage: redactSecrets(message).slice(0, 2_000) }),
  };
}

function isSessionNotFound(
  error: unknown,
  sessionId: string,
  providerCheck?: (error: unknown, sessionId: string) => boolean
): boolean {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    if (providerCheck?.(error, sessionId)) return true;
    const data = 'data' in error ? error.data : undefined;
    // ACP "resource not found" names the session as `sessionId` (SDK 2.x adapters) or as
    // the resource `uri` (older adapters).
    if (
      'code' in error &&
      error.code === -32002 &&
      data &&
      typeof data === 'object' &&
      (('sessionId' in data && data.sessionId === sessionId) ||
        ('uri' in data && data.uri === sessionId))
    )
      return true;
    error = 'cause' in error ? error.cause : undefined;
  }
  return false;
}

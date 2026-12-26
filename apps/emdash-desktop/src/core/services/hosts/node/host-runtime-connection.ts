import { runsTeamCommands } from '@emdash/core/primitives/emdash-config/api';
import { workspaceWireContract, type WireInitializeResult } from '@emdash/core/workspace-server';
import type { Unsubscribe } from '@emdash/shared';
import type { Scope } from '@emdash/shared/concurrency';
import { runWithTimeout, waitWithSignal, type Clock } from '@emdash/shared/scheduling';
import {
  client,
  connect,
  replaceableTransport,
  WireError,
  type Connection,
  type ContractClient,
  type WireTransport,
} from '@emdash/wire/rpc';
import type { WorkspaceServerTarget } from '../api/targets';
import {
  ChannelLivenessEvidence,
  observeChannel,
  type LivenessBudgets,
  type LivenessVerdict,
} from './liveness-evidence';
import { initializeWorkspaceServerTransport } from './workspace-server/connect/protocol';

export type HostRuntimeConnectionOptions = {
  scope: Scope;
  clock: Clock;
  open(target: WorkspaceServerTarget, signal: AbortSignal): Promise<WireTransport>;
  openTimeoutMs: number;
  initializeTimeoutMs: number;
  healthTimeoutMs: number;
  client?: { id: string; appVersion: string };
  onDisconnect(): void;
  onRequestTimeout(): void;
  /** Called on every inbound message or byte of the current channel; keep it cheap. */
  onInbound?(): void;
  /** A request on the current channel started waiting with nothing else unanswered. */
  onStreakStarted?(): void;
};

/**
 * One health sample. `unanswered` means the health deadline passed on the probed transport;
 * whether that is a failure is the supervisor's decision, made from the channel's evidence.
 */
export type HealthSample = 'answered' | 'unanswered';

/** Registry verbs that make the Host run lifecycle scripts. */
const LIFECYCLE_SCRIPT_VERBS: ReadonlySet<string> = new Set([
  'workspaceRegistry.activateWorkspace',
  'workspaceRegistry.runScript',
  'workspaceRegistry.deactivateWorkspace',
  'workspaceRegistry.deleteWorkspace',
  'workspaceRegistry.deleteWorktree',
]);
const TEARDOWN_VERBS: ReadonlySet<string> = new Set([
  'workspaceRegistry.deactivateWorkspace',
  'workspaceRegistry.deleteWorkspace',
  'workspaceRegistry.deleteWorktree',
]);

/** Before 13.8 a Host deletes whichever branch is checked out, so it is never asked to. */
function keepBranches(path: string, input: unknown): unknown {
  if (path !== 'workspaceRegistry.deleteWorktree' || !input || typeof input !== 'object') {
    return input;
  }
  const { branch: _branch, ...compatible } = input as Record<string, unknown>;
  return { ...compatible, deleteBranch: false };
}

type ObservedChannel = {
  generation: number;
  evidence: ChannelLivenessEvidence;
  stop: Unsubscribe;
  /** The channel's one outstanding health request, kept until answered or the channel goes. */
  health: { answer: Promise<void>; connection: Connection } | undefined;
};

/**
 * Owns Wire resources and single attempts. Recovery policy belongs to the supervisor.
 *
 * Each installed physical channel is observed directly, before the replaceable wrapper, with its
 * own liveness evidence (ADR 0008). Any second channel to the Host must be observed the same way
 * and stay under the supervisor.
 */
export class HostRuntimeConnection {
  readonly connection: Connection;
  readonly client: ContractClient<typeof workspaceWireContract>;
  private readonly scope: Scope;
  private readonly transport = replaceableTransport();
  private handshake: WireInitializeResult | undefined;
  private opening: Scope | undefined;
  private channel: ObservedChannel | undefined;
  private releasedAnsweredAt: number | undefined;

  constructor(private readonly options: HostRuntimeConnectionOptions) {
    this.scope = options.scope.child('host-runtime-connection');
    const connection = connect(this.transport, {
      clock: options.clock,
      maxHeldCalls: 0,
      instrumentation: {
        callEnd: ({ errorCode }) => {
          if (errorCode === 'TIMEOUT') options.onRequestTimeout();
        },
        snapshot: ({ errorCode }) => {
          if (errorCode === 'TIMEOUT') options.onRequestTimeout();
        },
      },
    });
    this.connection = {
      ...connection,
      call: (path, requested, options) => {
        // Check the installed channel immediately before dispatch, including on broker
        // rebind. A handshake cached in a chat tab can outlive the daemon it described.
        const peer = this.currentHandshake;
        const input = peer && peer.agreedMinor < 8 ? keepBranches(path, requested) : requested;
        if (peer && peer.agreedMinor < 7 && LIFECYCLE_SCRIPT_VERBS.has(path)) {
          return this.refuseTeamCommands(connection, path, input, options?.signal).then(() =>
            connection.call(path, input, options)
          );
        }
        if (
          peer &&
          peer.agreedMinor < 6 &&
          path === 'workspaceRegistry.createWorktree' &&
          input &&
          typeof input === 'object' &&
          'untrusted' in input
        ) {
          if (input.untrusted === true) {
            return Promise.reject(
              new WireError(
                'CONTRACT_MISMATCH',
                'Update this machine’s workspace server before checking out fork pull requests.',
                { delivery: 'not-sent' }
              )
            );
          }
          const { untrusted: _untrusted, ...compatible } = input;
          return connection.call(path, compatible, options);
        }
        if (
          peer &&
          peer.agreedMinor < 5 &&
          path === 'conversations.rename' &&
          input &&
          typeof input === 'object' &&
          'source' in input
        ) {
          // Legacy hosts only support unconditional renames. Never retry a sent request.
          const { source: _source, ...legacy } = input;
          return connection.call(path, legacy, options);
        }
        if (peer && peer.agreedMinor < 4) {
          if (
            path === 'acp.cancelTurn' &&
            input &&
            typeof input === 'object' &&
            'expectedTurnId' in input &&
            input.expectedTurnId !== undefined
          ) {
            return Promise.reject(
              new WireError(
                'CONTRACT_MISMATCH',
                'The current turn will finish first. Update this machine’s workspace server to use Send now.',
                { delivery: 'not-sent' }
              )
            );
          }
          if (path === 'acp.editQueuedPrompt') {
            return Promise.reject(
              new WireError(
                'CONTRACT_MISMATCH',
                'Update this machine’s workspace server to save queued prompt edits. Your edit has been kept.',
                { delivery: 'not-sent' }
              )
            );
          }
        }
        return connection.call(path, input, options);
      },
    };
    this.client = client(workspaceWireContract, this.connection);
    this.scope.add(
      this.transport.onDisconnect(() => {
        this.releaseChannel();
        if (!this.scope.disposed) options.onDisconnect();
      })
    );
    this.scope.add(() => this.releaseChannel());
    this.scope.signal.addEventListener('abort', () => this.transport.close(), { once: true });
    if (this.scope.signal.aborted) this.transport.close();
    this.scope.add(() => this.connection.dispose());
  }

  /**
   * Hosts below 13.7 run `.emdash.json` commands without approval, so calls that would run
   * them are refused. The config is read before every call and any failure to read it rejects.
   * Limitation: such a Host can still pick up an edit between this read and the call.
   */
  private async refuseTeamCommands(
    connection: Connection,
    path: string,
    input: unknown,
    signal: AbortSignal | undefined
  ): Promise<void> {
    const { workspaceId } = input as { workspaceId: string };
    const config = await client(
      workspaceWireContract,
      connection
    ).workspaceRegistry.getProjectConfig({ workspaceId }, { signal });
    // The Host resolves its own scripts the same way: without a config it runs none.
    if (!config.success) return;
    const { resolved } = config.data;
    if (TEARDOWN_VERBS.has(path) && !resolved.teardown?.value.trim()) return;
    const relevant = TEARDOWN_VERBS.has(path)
      ? { ...resolved, prepare: undefined, setup: undefined, run: undefined }
      : resolved;
    if (!runsTeamCommands(relevant)) return;
    throw new WireError(
      'CONTRACT_MISMATCH',
      'Update this machine’s workspace server. This project’s .emdash.json defines commands, and the installed version cannot ask for approval before running them.',
      { delivery: 'not-sent' }
    );
  }

  /** A transport is installed; this is not a claim of fresh responsiveness. */
  get connected(): boolean {
    return this.transport.connected;
  }

  /** Physical Wire generation for diagnostics and conditional detach, distinct from Host readiness. */
  get generation(): number {
    return this.transport.generation;
  }

  get currentHandshake(): WireInitializeResult | undefined {
    return this.connected ? this.handshake : undefined;
  }

  /** One bounded open + initialize + install. New attempts supersede unfinished ones. */
  async establish(target: WorkspaceServerTarget, callerSignal: AbortSignal): Promise<void> {
    this.scope.signal.throwIfAborted();
    callerSignal.throwIfAborted();
    void this.opening?.dispose(new Error('Runtime connection attempt superseded'));
    const opening = this.scope.child('establish');
    this.opening = opening;
    const signal = AbortSignal.any([callerSignal, opening.signal, this.scope.signal]);
    let candidate: WireTransport | undefined;
    let observed: ReturnType<typeof observeChannel> | undefined;
    let installed = false;
    try {
      const opened = await this.openCandidate(target, signal);
      candidate = opened;
      const handshake = await runWithTimeout(
        (inner) =>
          waitWithSignal(initializeWorkspaceServerTransport(opened, this.options.client), inner),
        { signal, clock: this.options.clock, timeoutMs: this.options.initializeTimeoutMs }
      );
      signal.throwIfAborted();
      this.handshake = handshake;
      // Evidence starts at install: the initialize reply just proved the channel answers.
      const evidence = new ChannelLivenessEvidence(
        this.options.clock,
        this.options.onInbound,
        this.options.onStreakStarted
      );
      observed = observeChannel(candidate, evidence);
      this.releaseChannel();
      this.transport.install(observed.transport);
      if (!this.connected) throw new Error('Host disconnected during initialization');
      this.channel = {
        generation: this.transport.generation,
        evidence,
        stop: observed.stop,
        health: undefined,
      };
      installed = true;
    } finally {
      if (!installed) {
        observed?.stop();
        candidate?.close?.();
      }
      if (this.opening === opening) this.opening = undefined;
      await opening.dispose();
    }
  }

  /**
   * One health sample on the current physical channel. A reply within `timeoutMs` is `answered`;
   * a deadline that passes on the same channel is `unanswered`. Any other failure (detach,
   * supersession, an error reply, cancellation) rejects.
   *
   * The health request is never withdrawn at the sample deadline: it stays outstanding, and keeps
   * counting against the channel's unanswered and silence budgets, until it is answered or the
   * channel is released. Later samples on the same channel wait for that request instead of
   * sending another, so at most one health request is outstanding per channel. Health evidence
   * applies only to the physical channel that carried the request.
   */
  async probe(
    callerSignal: AbortSignal,
    timeoutMs = this.options.healthTimeoutMs
  ): Promise<HealthSample> {
    const signal = AbortSignal.any([callerSignal, this.scope.signal]);
    signal.throwIfAborted();
    const channel = this.currentChannel();
    const physical = this.transport.current;
    if (!channel || !physical) throw new Error('Host attachment is unavailable');
    const health = (channel.health ??= this.sendHealth(channel, physical));
    const outcome = await new Promise<'answered' | 'deadline'>((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        reject(signal.reason);
      };
      const deadline = this.options.clock.schedule(
        timeoutMs,
        () => {
          cleanup();
          resolve('deadline');
        },
        { unref: true }
      );
      const cleanup = () => {
        deadline.dispose();
        signal.removeEventListener('abort', onAbort);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      health.answer.then(
        () => {
          cleanup();
          resolve('answered');
        },
        (error: unknown) => {
          cleanup();
          reject(error);
        }
      );
    });
    if (this.channel !== channel || channel.generation !== this.transport.generation)
      throw new Error('Superseded health response');
    return outcome === 'answered' ? 'answered' : 'unanswered';
  }

  /** Sends the channel's health request directly on its physical transport (no hold or replay). */
  private sendHealth(
    channel: ObservedChannel,
    physical: WireTransport
  ): NonNullable<ObservedChannel['health']> {
    // No Wire deadline: a timeout would withdraw the request; the sample deadline is local.
    const connection = connect(physical, { clock: this.options.clock, callTimeoutMs: 0 });
    const answer = client(workspaceWireContract, connection)
      .health(undefined)
      .then(() => {});
    const health = { answer, connection };
    void answer
      .catch(() => {})
      .finally(() => {
        if (channel.health === health) channel.health = undefined;
        connection.dispose();
      });
    return health;
  }

  /** Applies `budgets` to the current physical channel's evidence; undefined when detached. */
  liveness(budgets: LivenessBudgets): LivenessVerdict | undefined {
    return this.currentChannel()?.evidence.assess(budgets);
  }

  /**
   * Bytes heard so far on the current channel no longer vouch for it, e.g. after resume.
   * `suspendedMs` is taken off its unanswered streak; see `ChannelLivenessEvidence.markUncertain`.
   */
  markEvidenceUncertain(suspendedMs = 0): void {
    this.currentChannel()?.evidence.markUncertain(suspendedMs);
  }

  /** When a request was last answered on the current channel, or on the last released one. */
  get lastAnsweredAt(): number | undefined {
    return this.currentChannel()?.evidence.lastAnsweredAt ?? this.releasedAnsweredAt;
  }

  /** True when the current channel received any byte since evidence was last marked uncertain. */
  get heardSinceUncertain(): boolean {
    return this.currentChannel()?.evidence.heardSinceUncertain ?? false;
  }

  /** Release physical resources while retaining logical client/subscription identity. */
  detach(expectedGeneration?: number): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) return;
    void this.opening?.dispose(new Error('Runtime connection detached'));
    this.releaseChannel();
    this.transport.detach();
  }

  private currentChannel(): ObservedChannel | undefined {
    const channel = this.channel;
    return channel && channel.generation === this.transport.generation && this.connected
      ? channel
      : undefined;
  }

  private releaseChannel(): void {
    const channel = this.channel;
    this.channel = undefined;
    if (!channel) return;
    this.releasedAnsweredAt = channel.evidence.lastAnsweredAt;
    channel.health?.connection.dispose();
    channel.health = undefined;
    channel.stop();
  }

  dispose(): Promise<void> {
    return this.scope.dispose();
  }

  private async openCandidate(
    target: WorkspaceServerTarget,
    signal: AbortSignal
  ): Promise<WireTransport> {
    let accepted = false;
    let pending: Promise<WireTransport> | undefined;
    try {
      const candidate = await runWithTimeout(
        (inner) => {
          pending = this.options.open(target, inner);
          return pending;
        },
        { signal, clock: this.options.clock, timeoutMs: this.options.openTimeoutMs }
      );
      accepted = true;
      return candidate;
    } finally {
      if (!accepted)
        void pending?.then(
          (late) => late.close?.(),
          () => {}
        );
    }
  }
}

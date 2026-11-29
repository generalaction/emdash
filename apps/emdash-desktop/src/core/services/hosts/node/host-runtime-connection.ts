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
  /** A terminal or TUI input call on this connection failed (rejected or timed out). */
  onInputRejected?(): void;
  /** A request on the current channel started waiting with nothing else unanswered. */
  onStreakStarted?(): void;
};

/**
 * One health sample. `unanswered` means the health deadline passed on the probed transport;
 * whether that is a failure is the supervisor's decision, made from the channel's evidence.
 */
export type HealthSample = 'answered' | 'unanswered';

type ObservedChannel = {
  generation: number;
  evidence: ChannelLivenessEvidence;
  stop: Unsubscribe;
};

/** Owns Wire resources and single attempts. Recovery policy belongs to the supervisor. */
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
    this.connection = connect(this.transport, {
      clock: options.clock,
      maxHeldCalls: 0,
      instrumentation: {
        callEnd: ({ errorCode, ok, path }) => {
          if (errorCode === 'TIMEOUT') options.onRequestTimeout();
          if (!ok && path.endsWith('sendInput')) options.onInputRejected?.();
        },
        snapshot: ({ errorCode }) => {
          if (errorCode === 'TIMEOUT') options.onRequestTimeout();
        },
      },
    });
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
          waitWithSignal(
            initializeWorkspaceServerTransport(opened, undefined, this.options.client),
            inner
          ),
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
      this.channel = { generation: this.transport.generation, evidence, stop: observed.stop };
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
   * Sends one health request on the current physical transport. A reply within the health
   * deadline is `answered`; a deadline that passes on the same transport is `unanswered`. Any
   * other failure (detach, supersession, cancellation) rejects. Health evidence applies only to
   * the physical transport that received the request.
   */
  async probe(
    callerSignal: AbortSignal,
    timeoutMs = this.options.healthTimeoutMs
  ): Promise<HealthSample> {
    const signal = AbortSignal.any([callerSignal, this.scope.signal]);
    signal.throwIfAborted();
    const physical = this.transport.current;
    const generation = this.transport.generation;
    if (!physical) throw new Error('Host attachment is unavailable');
    // Probe the physical transport directly: never queue or replay on its replacement.
    const connection = connect(physical, { clock: this.options.clock, callTimeoutMs: timeoutMs });
    try {
      await client(workspaceWireContract, connection).health(undefined, { signal });
      if (generation !== this.transport.generation) throw new Error('Superseded health response');
      return 'answered';
    } catch (error) {
      const timedOut =
        error instanceof WireError &&
        error.code === 'TIMEOUT' &&
        !signal.aborted &&
        generation === this.transport.generation;
      if (timedOut) return 'unanswered';
      throw error;
    } finally {
      connection.dispose();
    }
  }

  /** Applies `budgets` to the current physical channel's evidence; undefined when detached. */
  liveness(budgets: LivenessBudgets): LivenessVerdict | undefined {
    return this.currentChannel()?.evidence.assess(budgets);
  }

  /** Discards the current channel's evidence gathered so far, e.g. after resume. */
  markEvidenceUncertain(): void {
    this.currentChannel()?.evidence.markUncertain();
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
    if (channel) this.releasedAnsweredAt = channel.evidence.lastAnsweredAt;
    channel?.stop();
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

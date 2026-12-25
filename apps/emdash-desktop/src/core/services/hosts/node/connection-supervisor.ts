import type { HostRef } from '@emdash/core/primitives/host/api';
import {
  runtimeHostUnavailable,
  type RuntimeResolveError,
} from '@emdash/core/primitives/runtime-resolution/api';
import type { Scope } from '@emdash/shared/concurrency';
import {
  monotonicClock,
  retrySchedule,
  runWithTimeout,
  waitWithSignal,
  type Clock,
  type TimerHandle,
  type RetrySchedule,
} from '@emdash/shared/scheduling';
import type { WireTransport } from '@emdash/wire/rpc';
import { cell, derived, peek, snapshot, type Readable } from '@emdash/wire/state';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import type { HostAvailabilityState, HostPreparingPhase } from '../api/availability';
import type { WorkspaceServerTarget } from '../api/targets';
import { HostRuntimeConnection } from './host-runtime-connection';
import {
  DEFAULT_LIVENESS_BUDGETS,
  type LivenessBudgets,
  type LivenessVerdict,
} from './liveness-evidence';
import type { HostServerOperationOwner } from './remote-host-workspace-server';
import { translateHostPreparationError } from './runtime-resolution';
import type { WorkspaceServerConnection } from './workspace-server/connect/wire-connection-manager';
import { WorkspaceServerProvisionError } from './workspace-server/provision/provisioner';

export type SupervisorWakeCause = 'online' | 'focus' | 'resume' | 'rpc-timeout' | 'retry' | 'timer';
export type HostConnectionState =
  | { kind: 'idle' | 'stopped' }
  | { kind: 'paused'; reason: 'operation' | 'stopped' | 'failed'; issue?: RuntimeResolveError }
  | {
      kind: 'connecting' | 'recovering';
      phase: HostPreparingPhase;
      attempt: number;
      issue?: RuntimeResolveError;
      nextAttemptAt?: number;
    }
  | { kind: 'checking'; generation: number }
  | { kind: 'ready'; generation: number; slow?: true }
  | { kind: 'blocked'; layer: 'ssh' | 'runtime'; issue: RuntimeResolveError };

export type HostConnectionSupervisorOptions = {
  scope: Scope;
  nextGeneration?(): number;
  host: HostRef;
  intent: {
    enabled(): boolean | undefined;
    runtimeWanted(): boolean;
    restore(): Promise<void>;
    maintainRuntime(): void;
  };
  ssh: {
    connected(): boolean;
    establish(signal: AbortSignal): Promise<void>;
    reset(): void;
    probe(signal: AbortSignal): Promise<void>;
  };
  runtime: {
    /** `explicit`: this attempt answers a Connect or Retry, so its start is not automatic. */
    prepare(signal: AbortSignal, options: { explicit: boolean }): Promise<WorkspaceServerTarget>;
    open(target: WorkspaceServerTarget, signal: AbortSignal): Promise<WireTransport>;
    cancel(): void;
  };
  /**
   * Measures every liveness duration, deadline and scheduling gap. Defaults to a monotonic clock so
   * wall-clock corrections cannot stretch or shrink a budget; its values are not timestamps.
   */
  clock?: Clock;
  /** Wall time, used only for timestamps that leave the supervisor (`nextAttemptAt`, logs). */
  wallClock?: () => number;
  random?: () => number;
  retrySchedule?: RetrySchedule;
  /** Cadence of health samples while the channel is answering. */
  healthIntervalMs?: number;
  /** Deadline of one health sample. A missed deadline is not by itself a failure. */
  healthTimeoutMs?: number;
  /** Detach when no byte arrives for this long while a request awaits an answer. */
  silenceBudgetMs?: number;
  /** Re-initialize Wire when no request is answered for this long, even while bytes arrive. */
  unansweredBudgetMs?: number;
  /** Display only: flag a ready Host as slow after this much silence with a request outstanding. */
  slowAfterMs?: number;
  /**
   * Longest retry delay while the link is demonstrably alive (SSH answered after the attempt
   * failed), as when only the workspace server is unresponsive. Defaults to 10 s.
   */
  liveLinkRetryCapMs?: number;
  /**
   * Longest retry delay during the first `earlyOutageWindowMs` of an outage (defaults: 10 s for
   * 2 min). Most outages are short and the user is waiting; after the window the schedule grows
   * as usual so a long outage is not hammered.
   */
  earlyOutageRetryCapMs?: number;
  earlyOutageWindowMs?: number;
  openTimeoutMs?: number;
  initializeTimeoutMs?: number;
  preparationTimeoutMs?: number;
  client?: { id: string; appVersion: string };
  onReady?(attachment: WorkspaceServerConnection): void;
  log?(state: HostConnectionState, detail: Record<string, unknown>): void;
  /** Connection events: transitions at info, per-sample detail at debug (rate-limited). */
  logger?: {
    warn?(message: string, fields?: Record<string, unknown>): void;
    info?(message: string, fields?: Record<string, unknown>): void;
    debug?(message: string, fields?: Record<string, unknown>): void;
  };
};

/** A capped retry delay is drawn uniformly from [cap * (1 - this), cap]. */
const CAPPED_RETRY_JITTER = 0.2;
const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
const DEFAULT_HEALTH_INTERVAL_MS = 15_000;
const DEFAULT_SLOW_AFTER_MS = 9_000;
const DEFAULT_LIVE_LINK_RETRY_CAP_MS = 10_000;
const DEFAULT_EARLY_OUTAGE_RETRY_CAP_MS = 10_000;
const DEFAULT_EARLY_OUTAGE_WINDOW_MS = 120_000;
const DEFAULT_PREPARATION_TIMEOUT_MS = 120_000;

/** Per-sample debug lines are rate-limited to one per this interval unless the verdict changes. */
const SAMPLE_LOG_INTERVAL_MS = 5_000;

type Waiter = { kind: 'ssh' | 'runtime'; resolve(): void; reject(error: unknown): void };
type SshProbeResult = { healthy: boolean; elapsedMs: number };

/** One lifecycle owner; physical adapters never schedule another recovery loop. */
export class HostConnectionSupervisor {
  private readonly stateCell = cell<HostConnectionState>({ kind: 'idle' });
  readonly state: Readable<HostConnectionState> = this.stateCell;
  // This total projection always has a value; unlike async queries it cannot be loading.
  readonly availability = derived(() =>
    projectAvailability(snapshot(this.state).value)
  ) as Readable<HostAvailabilityState>;
  readonly attachment: WorkspaceServerConnection;
  private readonly scope: Scope;
  private readonly clock: Clock;
  private readonly wallNow: () => number;
  private operations: Scope;
  private readonly runtimeConnection: HostRuntimeConnection;
  private readonly waiters = new Set<Waiter>();
  private runtimePolicy:
    | { kind: 'active' }
    | { kind: 'paused'; reason: 'operation' | 'stopped' | 'failed'; issue?: RuntimeResolveError }
    | { kind: 'blocked'; issue: RuntimeResolveError } = { kind: 'active' };
  private readonly retrySchedule: RetrySchedule;
  private lastCause = 'startup';
  private target: WorkspaceServerTarget | undefined;
  private generation = 0;
  private epoch = 0;
  private active: Scope | undefined;
  private timer: TimerHandle | undefined;
  /** Wall time of the last successful validation; logged only. */
  private lastValidatedAt = 0;
  /** A health sample went unanswered within budget; sample again without waiting an interval. */
  private suspect = false;
  /** After resume or a scheduling gap, an unanswered sample with no bytes since is conclusive. */
  private freshEvidenceRequired = false;
  private timerDueAt: number | undefined;
  private slowTimer: TimerHandle | undefined;
  /** When the channel was first found suspect in the current doubt episode. */
  private suspectSince: number | undefined;
  /** The current outage, from detach or loss until the next ready. */
  private episode: { startedAt: number; reason: string } | undefined;
  private lastSampleLog = { at: -Infinity, kind: '' };
  private lastFocusAt = -Infinity;
  private lastOnlineAt = -Infinity;
  private systemSuspended = false;
  /** Monotonic time of the last `suspendSystem()`, until the matching `resume()`. */
  private suspendedAt: number | undefined;
  private resettingSsh = false;
  /** A Connect or Retry not yet answered by an attempt of its own, or by a usable channel. */
  private explicitRequested = false;
  /** The SSH block currently reflects a failed persisted-intent read. */
  private intentReadFailed = false;

  constructor(private readonly options: HostConnectionSupervisorOptions) {
    this.scope = options.scope.child('host-connection');
    this.operations = this.scope.child('server-operations');
    this.clock = options.clock ?? monotonicClock;
    this.wallNow = options.wallClock ?? (() => Date.now());
    this.retrySchedule =
      options.retrySchedule ??
      retrySchedule({
        delaysMs: [500, 1_000, 2_000, 5_000, 10_000, 20_000, 30_000],
        repeatLast: true,
        jitter: { random: options.random },
      });
    this.runtimeConnection = new HostRuntimeConnection({
      scope: this.scope,
      clock: this.clock,
      open: (target, signal) => options.runtime.open(target, signal),
      openTimeoutMs: options.openTimeoutMs ?? 10_000,
      initializeTimeoutMs: options.initializeTimeoutMs ?? 10_000,
      healthTimeoutMs: options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
      client: options.client,
      onRequestTimeout: () => this.revalidate('rpc-timeout'),
      // Data arrived: a slow indication clears at once, without waiting for the next sample.
      onInbound: () => {
        if (!this.slow) return;
        this.setSlow(false);
        // Requests may still be outstanding: notice the next silent stretch too.
        this.watchForSlow();
      },
      onStreakStarted: () => this.watchForSlow(),
      onDisconnect: () => {
        if (
          this.scope.disposed ||
          this.options.intent.enabled() !== true ||
          this.systemSuspended ||
          !this.runtimeWanted
        )
          return;
        this.beginEpisode('transport-closed');
        void this.timer?.dispose();
        this.timer = undefined;
        this.publish({ kind: 'recovering', phase: 'handshaking', attempt: 1 });
        if (!this.active) this.start();
      },
    });
    const target = () => {
      if (!this.target) throw new Error('Host attachment is not initialized');
      return this.target;
    };
    this.attachment = {
      get target() {
        return target();
      },
      connection: this.runtimeConnection.connection,
      client: this.runtimeConnection.client,
      ready: async () => {
        await this.awaitUsable();
        const handshake = this.runtimeConnection.currentHandshake;
        if (!handshake) throw new Error('Host handshake is unavailable');
        return handshake;
      },
      currentHandshake: () => this.runtimeConnection.currentHandshake,
    };
    this.scope.signal.addEventListener(
      'abort',
      () => {
        this.cancel();
        void this.slowTimer?.dispose();
        this.options.runtime.cancel();
        this.resetSsh();
        void this.runtimeConnection.dispose();
        this.publish({ kind: 'idle' });
        this.rejectWaiters(this.runtimeUnavailable('Host identity disposed'));
      },
      { once: true }
    );
  }

  private get sshBlocked(): boolean {
    const state = peek(this.state);
    return state.kind === 'blocked' && state.layer === 'ssh';
  }

  private get runtimePaused(): boolean {
    return this.runtimePolicy.kind === 'paused';
  }

  private get runtimeBlock(): RuntimeResolveError | undefined {
    return this.runtimePolicy.kind === 'blocked' ? this.runtimePolicy.issue : undefined;
  }

  private get runtimeWanted(): boolean {
    return !this.runtimePaused && this.options.intent.runtimeWanted();
  }

  releaseRuntime(): void {
    if (this.scope.disposed || this.runtimeWanted || this.runtimePaused) return;
    this.cancel();
    this.runtimeConnection.detach();
    this.rejectWaiters(this.runtimeUnavailable('Runtime demand released'), 'runtime');
    // Lease ownership never clears an actionable block or disconnected intent.
    if (this.options.intent.enabled() && peek(this.state).kind !== 'blocked') {
      this.publish({ kind: 'idle' });
      this.start();
    }
  }

  private runtimeUnavailable(message: string): RuntimeResolveError {
    return runtimeHostUnavailable(this.options.host, 'runtime-unavailable', message);
  }

  restoreIntent(): void {
    if (this.scope.disposed) return;
    if (this.options.intent.enabled() === false) this.publish({ kind: 'stopped' });
    else if (this.options.intent.enabled()) {
      if (this.intentReadFailed && this.sshBlocked) {
        this.intentReadFailed = false;
        this.publish({ kind: 'idle' });
      }
      this.start();
    }
  }

  intentFailed(error: unknown, options: { fromRead?: boolean } = {}): void {
    if (options.fromRead !== false) this.intentReadFailed = true;
    this.publish({
      kind: 'blocked',
      layer: 'ssh',
      issue: translateHostPreparationError(this.options.host, 'connecting', error),
    });
  }

  assertCanConnect(runtime: boolean): void {
    if (this.scope.disposed) throw this.runtimeUnavailable('Host identity disposed');
    if (
      runtime &&
      this.runtimePolicy.kind === 'paused' &&
      this.runtimePolicy.reason === 'operation'
    ) {
      throw this.runtimeUnavailable('A workspace server operation is in progress');
    }
  }

  activate(runtime: boolean): void {
    this.lastCause = 'connect';
    // An explicit Connect supersedes any block caused by an earlier persisted-intent read.
    this.intentReadFailed = false;
    if (this.operations.disposed) this.operations = this.scope.child('server-operations');
    if (runtime) {
      this.runtimePolicy = { kind: 'active' };
      this.explicitRequested = true;
    }
    if (this.sshBlocked || peek(this.state).kind === 'stopped') {
      this.publish({ kind: 'idle' });
    }
    if (runtime && (peek(this.state).kind === 'ready' || peek(this.state).kind === 'recovering'))
      this.revalidate('retry');
    else this.start();
  }

  async ensureSsh(signal?: AbortSignal): Promise<void> {
    await (signal
      ? waitWithSignal(this.options.intent.restore(), signal)
      : this.options.intent.restore());
    await this.wait('ssh', signal);
  }

  getAttachment(): WorkspaceServerConnection {
    return this.attachment;
  }

  async awaitUsable(signal?: AbortSignal): Promise<number> {
    if (this.runtimePaused) throw this.runtimeUnavailable('Workspace server is stopped');
    if (!this.runtimeWanted)
      throw this.runtimeUnavailable('Host runtime requires an active demand');
    await (signal
      ? waitWithSignal(this.options.intent.restore(), signal)
      : this.options.intent.restore());
    await this.wait('runtime', signal);
    return this.generation;
  }

  revalidate(cause: SupervisorWakeCause): void {
    if (this.scope.disposed || this.systemSuspended || this.options.intent.enabled() !== true)
      return;
    // A health timer far past due means the event loop was paused (sleep): treat as resume.
    if (cause !== 'resume' && this.schedulingGapDetected()) {
      this.resume();
      return;
    }
    const state = peek(this.state);
    this.lastCause = cause;
    if (this.sshBlocked && cause !== 'retry') return;
    if (cause === 'focus') {
      if (this.clock.now() - this.lastFocusAt < 30_000) return;
      this.lastFocusAt = this.clock.now();
    }
    if (cause === 'online') {
      if (this.clock.now() - this.lastOnlineAt < 30_000) return;
      this.lastOnlineAt = this.clock.now();
    }
    if (cause === 'retry' && state.kind === 'blocked') {
      this.runtimePolicy = { kind: 'active' };
      this.publish({ kind: 'idle' });
    }
    // Routine hints and request timeouts only bring a health sample forward. The verdict comes
    // from the channel's liveness budgets, so a ready snapshot stays ready (and keeps accepting
    // live input) until the evidence establishes a failure.
    const keepReady =
      state.kind === 'ready' &&
      this.runtimeConnection.connected &&
      (cause === 'focus' || cause === 'online' || cause === 'timer' || cause === 'rpc-timeout');
    if (this.active) {
      if (state.kind === 'ready' && !keepReady && !this.runtimeBlock)
        this.publish({ kind: 'checking', generation: this.generation });
      if (
        (cause !== 'retry' && cause !== 'online') ||
        state.kind !== 'recovering' ||
        state.nextAttemptAt === undefined
      )
        return;
      this.cancel();
    }
    void this.timer?.dispose();
    this.timer = undefined;
    this.timerDueAt = undefined;
    if (
      !this.runtimeConnection.connected &&
      ((this.runtimeWanted && !this.runtimeBlock) || !this.options.ssh.connected())
    ) {
      this.start();
      return;
    }
    const wireProbe = this.runtimeConnection.connected;
    const attemptScope = this.scope.child('connection-attempt');
    this.active = attemptScope;
    if (!keepReady && !this.runtimeBlock)
      this.publish({ kind: 'checking', generation: this.generation });
    const epoch = this.epoch;
    void attemptScope
      .run('validate', () =>
        wireProbe
          ? this.validateWire(attemptScope, epoch)
          : this.validateSshOnly(attemptScope, epoch)
      )
      .exit.then(() => this.finishAttempt(attemptScope, epoch));
  }

  private probeSsh(signal: AbortSignal): Promise<SshProbeResult> {
    const startedAt = this.clock.now();
    const elapsed = () => this.clock.now() - startedAt;
    return runWithTimeout((inner) => this.options.ssh.probe(inner), {
      signal,
      clock: this.clock,
      timeoutMs: this.options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
    }).then(
      () => ({ healthy: true, elapsedMs: elapsed() }),
      () => ({ healthy: false, elapsedMs: elapsed() })
    );
  }

  /** SSH-only intent: the retained SSH connection is the only evidence. */
  private async validateSshOnly(attemptScope: Scope, epoch: number): Promise<void> {
    const ssh = await this.probeSsh(attemptScope.signal);
    if (!this.isCurrent(attemptScope, epoch)) return;
    if (ssh.healthy) {
      this.lastValidatedAt = this.wallNow();
      this.publish(
        this.runtimeBlock
          ? { kind: 'blocked', layer: 'runtime', issue: this.runtimeBlock }
          : { kind: 'idle' }
      );
      this.resolveWaiters();
      return;
    }
    this.replaceWire({ reason: 'ssh-probe-failed', resetSsh: true, ssh });
  }

  /**
   * Samples the retained Wire channel and applies the liveness policy. One unanswered sample is
   * not a failure: the channel is detached only when it has been silent for the silence budget
   * (SSH is then replaced too if its own probe fails), or when bytes keep arriving but nothing has
   * been answered for the unanswered budget (Wire is re-initialized; SSH is demonstrably alive and
   * the daemon is never restarted here). After resume or a scheduling gap, an unanswered sample
   * with no bytes since is conclusive, because pre-sleep evidence no longer counts.
   */
  private async validateWire(attemptScope: Scope, epoch: number): Promise<void> {
    const signal = attemptScope.signal;
    const strict = this.freshEvidenceRequired;
    // Validate SSH alongside the Wire sample once the channel is in doubt, so a dead SSH
    // connection does not consume another deadline before replacement.
    const concurrentSsh = strict || this.suspect ? this.probeSsh(signal) : undefined;
    const sshHealthy = () => concurrentSsh ?? this.probeSsh(signal);
    let sample: 'answered' | 'unanswered';
    try {
      sample = await this.runtimeConnection.probe(signal, this.sampleDeadlineMs());
    } catch (error) {
      // Detached, superseded or cancelled: this transport cannot serve the attachment.
      const ssh = await sshHealthy();
      if (!this.isCurrent(attemptScope, epoch)) return;
      this.replaceWire({
        reason: 'health-request-failed',
        resetSsh: !ssh.healthy,
        ssh,
        error: String(error),
      });
      return;
    }
    if (!this.isCurrent(attemptScope, epoch)) return;
    const sampledGeneration = this.runtimeConnection.generation;
    const assess = (): LivenessVerdict => {
      const current = this.runtimeConnection.liveness(this.budgets) ?? {
        kind: 'silent',
        silentForMs: 0,
        unansweredForMs: 0,
      };
      return strict && current.kind === 'pending' && !this.runtimeConnection.heardSinceUncertain
        ? { ...current, kind: 'silent' }
        : current;
    };
    let verdict: LivenessVerdict = sample === 'answered' ? { kind: 'idle' } : assess();
    this.logSample(sample, verdict);
    for (;;) {
      switch (verdict.kind) {
        case 'idle':
          // Answered, or nothing is outstanding any more.
          if (this.suspectSince !== undefined) {
            this.info('Host connection answering again', {
              suspectForMs: this.clock.now() - this.suspectSince,
            });
            this.suspectSince = undefined;
          }
          this.lastValidatedAt = this.wallNow();
          this.suspect = false;
          this.freshEvidenceRequired = false;
          this.explicitRequested = false;
          if (peek(this.state).kind !== 'ready')
            this.publish({ kind: 'ready', generation: this.generation });
          this.resolveWaiters();
          return;
        case 'pending':
          // The channel stays attached: a Connect or Retry has nothing to start.
          this.explicitRequested = false;
          if (verdict.silentForMs >= this.slowAfterMs) this.setSlow(true, verdict.silentForMs);
          if (this.suspectSince === undefined) {
            this.suspectSince = this.clock.now();
            this.info('Host connection suspect', {
              silentForMs: verdict.silentForMs,
              unansweredForMs: verdict.unansweredForMs,
              cause: this.lastCause,
            });
          }
          this.suspect = true;
          return;
        case 'unanswered':
          this.replaceWire({
            reason: 'unanswered',
            resetSsh: false,
            silentForMs: verdict.silentForMs,
            unansweredForMs: verdict.unansweredForMs,
          });
          return;
        case 'silent': {
          const ssh = await sshHealthy();
          if (!this.isCurrent(attemptScope, epoch)) return;
          // The channel was replaced or lost while SSH was probed; that path owns recovery.
          if (this.runtimeConnection.generation !== sampledGeneration) return;
          // Bytes or an answer may have arrived during the SSH probe: decide on current evidence.
          const now = assess();
          if (now.kind !== 'silent') {
            this.logSample('after-ssh-probe', now);
            verdict = now;
            continue;
          }
          this.replaceWire({
            reason: strict ? 'silent-after-resume' : 'silence',
            resetSsh: !ssh.healthy,
            ssh,
            silentForMs: now.silentForMs,
            unansweredForMs: now.unansweredForMs,
          });
          return;
        }
      }
    }
  }

  /** Detaches the Wire channel for replacement; `resetSsh` also replaces the SSH connection. */
  private replaceWire(
    detail: { reason: string; resetSsh: boolean; ssh?: SshProbeResult } & Record<string, unknown>
  ): void {
    const { reason, resetSsh, ssh, ...evidence } = detail;
    this.info('Host connection detached', { reason, resetSsh, ...evidence });
    this.beginEpisode(reason, {
      resetSsh,
      silentForMs: typeof evidence.silentForMs === 'number' ? evidence.silentForMs : undefined,
    });
    this.suspect = false;
    this.suspectSince = undefined;
    this.publish({ kind: 'recovering', phase: 'handshaking', attempt: 1 });
    this.runtimeConnection.detach();
    if (resetSsh) {
      this.info('Host SSH connection reset', {
        reason,
        sshProbe: ssh ? (ssh.healthy ? 'ok' : 'failed') : 'not-run',
        sshProbeElapsedMs: ssh?.elapsedMs,
      });
      this.resetSsh();
    }
  }

  /**
   * Starts an outage episode and writes its first of two warn-level lines (the default log level
   * shows warnings only). Later losses in the same episode add nothing.
   */
  private beginEpisode(reason: string, detail: { resetSsh?: boolean; silentForMs?: number } = {}) {
    if (this.episode) return;
    const now = this.clock.now();
    this.episode = { startedAt: now, reason };
    const lastAnsweredAt = this.runtimeConnection.lastAnsweredAt;
    this.options.logger?.warn?.('Host connection lost', {
      host: this.options.host,
      reason,
      silenceSeconds: detail.silentForMs !== undefined ? seconds(detail.silentForMs) : undefined,
      secondsSinceLastAnswer:
        lastAnsweredAt !== undefined ? seconds(now - lastAnsweredAt) : undefined,
      sshReset: detail.resetSsh ?? false,
    });
  }

  private info(message: string, fields: Record<string, unknown> = {}): void {
    this.options.logger?.info?.(message, { host: this.options.host, ...fields });
  }

  /** One debug line per sample, rate-limited unless the verdict kind changes. */
  private logSample(sample: string, verdict: LivenessVerdict): void {
    const now = this.clock.now();
    if (
      verdict.kind === this.lastSampleLog.kind &&
      now - this.lastSampleLog.at < SAMPLE_LOG_INTERVAL_MS
    )
      return;
    this.lastSampleLog = { at: now, kind: verdict.kind };
    this.options.logger?.debug?.('Host health sample', {
      host: this.options.host,
      sample,
      verdict: verdict.kind,
      ...(verdict.kind === 'idle'
        ? {}
        : { silentForMs: verdict.silentForMs, unansweredForMs: verdict.unansweredForMs }),
    });
  }

  private get budgets(): LivenessBudgets {
    return {
      silenceBudgetMs: this.options.silenceBudgetMs ?? DEFAULT_LIVENESS_BUDGETS.silenceBudgetMs,
      unansweredBudgetMs:
        this.options.unansweredBudgetMs ?? DEFAULT_LIVENESS_BUDGETS.unansweredBudgetMs,
    };
  }

  /**
   * A sample normally waits the health deadline. While requests are already unanswered it ends
   * when the nearer budget would run out, so the verdict lands on the budget, not up to one
   * deadline later.
   */
  private sampleDeadlineMs(): number {
    const deadline = this.options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    const verdict = this.runtimeConnection.liveness(this.budgets);
    if (verdict === undefined || verdict.kind === 'idle') return deadline;
    // A budget is already spent: conclude now instead of waiting a full deadline.
    if (verdict.kind !== 'pending') return 1;
    const untilSlow = this.slow ? Infinity : this.slowAfterMs - verdict.silentForMs;
    const remaining = Math.min(
      this.budgets.silenceBudgetMs - verdict.silentForMs,
      this.budgets.unansweredBudgetMs - verdict.unansweredForMs,
      untilSlow > 0 ? untilSlow : Infinity
    );
    // Rounded up: timers take whole milliseconds, and one that fired a fraction early would
    // find the budget not quite spent.
    return Math.max(1, Math.min(deadline, Math.ceil(remaining)));
  }

  /**
   * Display only: health samples run every 15 s while a channel answers, too sparse to notice
   * ~9 s of silence. While a request is unanswered, check the evidence when the slow threshold
   * would be reached (re-armed from the latest inbound byte) and flag the ready state as slow.
   * It starts no probe and changes no recovery decision.
   */
  private watchForSlow(): void {
    if (this.slowTimer?.active || this.scope.disposed) return;
    const verdict = this.runtimeConnection.liveness(this.budgets);
    if (verdict === undefined || verdict.kind === 'idle') return;
    const remaining = this.slowAfterMs - verdict.silentForMs;
    if (remaining <= 0) {
      if (verdict.kind === 'pending') this.setSlow(true, verdict.silentForMs);
      return;
    }
    this.slowTimer = this.clock.schedule(
      Math.ceil(remaining),
      () => {
        this.slowTimer = undefined;
        this.watchForSlow();
      },
      { unref: true }
    );
  }

  private get slowAfterMs(): number {
    return this.options.slowAfterMs ?? DEFAULT_SLOW_AFTER_MS;
  }

  private get slow(): boolean {
    const state = peek(this.state);
    return state.kind === 'ready' && state.slow === true;
  }

  /**
   * Display only: marks or clears the ready state as slow. It changes nothing about recovery,
   * input, or the evidence; it only lets the UI say the connection is waiting for data.
   */
  private setSlow(slow: boolean, silentForMs?: number): void {
    const state = peek(this.state);
    if (state.kind !== 'ready' || (state.slow === true) === slow) return;
    if (slow) this.info('Host connection slow', { silentForMs });
    else this.info('Host connection no longer slow');
    this.publish(
      slow
        ? { kind: 'ready', generation: state.generation, slow: true }
        : { kind: 'ready', generation: state.generation }
    );
  }

  private schedulingGapDetected(): boolean {
    return (
      this.timer?.active === true &&
      this.timerDueAt !== undefined &&
      this.clock.now() - this.timerDueAt >
        (this.options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS)
    );
  }

  sshDisconnected(): void {
    if (
      this.resettingSsh ||
      this.scope.disposed ||
      !this.options.intent.enabled() ||
      this.sshBlocked
    )
      return;
    this.beginEpisode('ssh-closed');
    this.runtimeConnection.detach();
    this.publish({ kind: 'recovering', phase: 'connecting', attempt: 1 });
    if (!this.active) this.start();
  }

  suspendSystem(): void {
    if (this.scope.disposed) return;
    this.systemSuspended = true;
    this.suspendedAt ??= this.clock.now();
    const pending = this.active !== undefined;
    this.cancel();
    if (pending && !this.runtimeConnection.connected) this.resetSsh();
    if (this.options.intent.enabled() && peek(this.state).kind !== 'blocked')
      this.publish({ kind: 'checking', generation: this.generation });
  }

  resume(): void {
    if (this.scope.disposed) return;
    this.systemSuspended = false;
    // Only a known suspend is taken off the unanswered streak, and only when the clock counted
    // it (a monotonic clock does not advance during sleep on Linux and macOS). A resume without
    // a suspend (a scheduling gap) discounts nothing.
    const suspendedMs = this.suspendedAt === undefined ? 0 : this.clock.now() - this.suspendedAt;
    this.suspendedAt = undefined;
    // Resume may arrive without suspend (or after the event loop was paused).
    this.cancel();
    if (this.runtimeWanted && !this.runtimeBlock && !this.runtimeConnection.connected) {
      this.info('Host SSH connection reset', { reason: 'resume-without-channel' });
      this.beginEpisode('resume-without-channel', { resetSsh: true });
      this.resetSsh();
    }
    // Evidence gathered before sleep no longer counts; the next sample must earn fresh evidence.
    this.freshEvidenceRequired = true;
    this.runtimeConnection.markEvidenceUncertain(suspendedMs);
    this.revalidate('resume');
  }

  stop(): void {
    if (this.scope.disposed) throw this.runtimeUnavailable('Host identity disposed');
    this.explicitRequested = false;
    void this.operations.dispose(new Error('Host was disconnected'));
    if (this.runtimePolicy.kind === 'paused' && this.runtimePolicy.reason === 'operation') {
      this.runtimePolicy = { kind: 'active' };
    }
    this.cancel();
    this.publish({ kind: 'stopped' });
    this.rejectWaiters(new Error('Host was disconnected'));
    this.options.runtime.cancel();
    this.runtimeConnection.detach();
    this.resetSsh();
  }

  /** Cancels runtime recovery for an explicit server lifecycle operation. */
  pauseRuntime(
    issue?: RuntimeResolveError,
    reason: 'operation' | 'stopped' | 'failed' = 'stopped'
  ): void {
    this.cancel();
    this.runtimePolicy = { kind: 'paused', reason, issue };
    this.rejectWaiters(this.runtimeUnavailable('Workspace server is stopped'), 'runtime');
    this.target = undefined;
    this.runtimeConnection.detach();
    this.publish({ kind: 'idle' });
    this.start();
  }

  resumeRuntime(): void {
    this.runtimePolicy = { kind: 'active' };
    this.options.intent.maintainRuntime();
    this.revalidate('retry');
  }

  serverOperationOwner(connectionSignal: () => AbortSignal | undefined): HostServerOperationOwner {
    const scope = this.operations;
    let paused = false;
    let ssh: AbortSignal | undefined;
    return {
      scope,
      before: async (action, signal) => {
        await this.ensureSsh(signal);
        signal.throwIfAborted();
        if (!action.startsWith('refresh')) {
          this.pauseRuntime(undefined, 'operation');
          paused = true;
          ssh = connectionSignal();
          return ssh ? AbortSignal.any([signal, ssh]) : signal;
        }
      },
      settled: (action, result) => {
        if (!paused || scope.disposed || this.scope.disposed || this.operations !== scope) return;
        if (result.success) {
          if (action !== 'stop') this.resumeRuntime();
          else this.pauseRuntime();
        } else if (
          result.error instanceof SshConnectionFailure ||
          ssh?.aborted ||
          this.sshBlocked ||
          !this.options.ssh.connected()
        ) {
          // SSH recovery owns the published state. Do not clear an authentication block or
          // leave runtime demand paused when the next physical connection becomes usable.
          this.runtimePolicy =
            action === 'stop' ? { kind: 'paused', reason: 'stopped' } : { kind: 'active' };
          if (action !== 'stop') this.options.intent.maintainRuntime();
          this.start();
        } else {
          this.options.logger?.warn?.('Workspace server recovery stopped', {
            host: this.options.host,
            action,
            error: result.error instanceof Error ? result.error.message : String(result.error),
          });
          this.pauseRuntime(
            translateHostPreparationError(this.options.host, 'provisioning', result.error),
            'failed'
          );
        }
      },
    };
  }

  async dispose(): Promise<void> {
    await this.scope.dispose();
  }

  private start(): void {
    if (
      this.active ||
      this.scope.disposed ||
      this.systemSuspended ||
      !this.options.intent.enabled()
    )
      return;
    if (this.sshBlocked) return;
    if (
      this.options.ssh.connected() &&
      (!this.runtimeWanted || this.runtimeConnection.connected || this.runtimeBlock)
    ) {
      this.resolveWaiters();
      this.scheduleHealth();
      return;
    }
    void this.timer?.dispose();
    this.timer = undefined;
    const attemptScope = this.scope.child('connection-attempt');
    this.active = attemptScope;
    const epoch = this.epoch;
    void attemptScope
      .run('recover', () => this.recover(attemptScope, epoch))
      .exit.then(() => this.finishAttempt(attemptScope, epoch));
  }

  private finishAttempt(attempt: Scope, epoch: number): void {
    const current = this.isCurrent(attempt, epoch);
    void attempt.dispose();
    if (!current) return;
    this.active = undefined;
    if (
      this.runtimeConnection.connected ||
      ((!this.runtimeWanted || this.runtimeBlock) && this.options.ssh.connected())
    ) {
      this.scheduleHealth();
    } else if (
      peek(this.state).kind === 'recovering' ||
      (this.runtimeWanted && !this.runtimeBlock)
    ) {
      // A disconnect may arrive after readiness settles but before this run exits, and a Connect
      // or Retry may arrive while a health check holds the attempt slot.
      this.start();
    }
  }

  private async recover(attemptScope: Scope, epoch: number): Promise<void> {
    const signal = attemptScope.signal;
    // An outage is measured from its episode (detach or loss), or from this run when none began.
    const startedAt = this.episode?.startedAt ?? this.clock.now();
    let attempt = 0;
    while (this.isCurrent(attemptScope, epoch)) {
      attempt += 1;
      const explicit = this.explicitRequested;
      this.explicitRequested = false;
      let phase: HostPreparingPhase = 'connecting';
      const progress = (next: HostPreparingPhase) => {
        phase = next;
        this.publish({ kind: this.generation ? 'recovering' : 'connecting', phase, attempt });
      };
      try {
        progress('connecting');
        await waitWithSignal(this.options.ssh.establish(signal), signal);
        if (!this.isCurrent(attemptScope, epoch)) return;
        this.lastValidatedAt = this.wallNow();
        this.resolveWaiters();
        if (this.runtimeBlock) {
          this.publish({ kind: 'blocked', layer: 'runtime', issue: this.runtimeBlock });
          return;
        }
        if (!this.runtimeWanted) {
          this.publish({ kind: 'idle' });
          return;
        }
        progress('provisioning');
        // An explicit Connect or Retry verifies the daemon again instead of trusting the cache.
        const target =
          (explicit ? undefined : this.target) ??
          (await runWithTimeout((inner) => this.options.runtime.prepare(inner, { explicit }), {
            signal,
            clock: this.clock,
            timeoutMs: this.options.preparationTimeoutMs ?? DEFAULT_PREPARATION_TIMEOUT_MS,
          }));
        if (!this.isCurrent(attemptScope, epoch)) return;
        this.target = target;
        progress('handshaking');
        await this.runtimeConnection.establish(target, signal);
        if (!this.isCurrent(attemptScope, epoch)) return;
        // A disconnect can arrive between installation and this continuation.
        if (!this.runtimeConnection.connected)
          throw new Error('Host disconnected during initialization');
        const installedGeneration = this.runtimeConnection.generation;
        try {
          this.generation = this.options.nextGeneration?.() ?? this.generation + 1;
          this.lastValidatedAt = this.wallNow();
          // The new channel's own evidence starts now.
          this.suspect = false;
          this.freshEvidenceRequired = false;
          this.explicitRequested = false;
          this.publish({ kind: 'ready', generation: this.generation });
          const episode = this.episode;
          this.episode = undefined;
          if (episode)
            this.options.logger?.warn?.('Host connection restored', {
              host: this.options.host,
              reason: episode.reason,
              episodeSeconds: seconds(this.clock.now() - episode.startedAt),
              attempts: attempt,
            });
          this.info('Host connection ready', {
            generation: this.generation,
            attempts: attempt,
            ...(episode
              ? { reason: episode.reason, episodeMs: this.clock.now() - episode.startedAt }
              : {}),
          });
          this.options.onReady?.(this.attachment);
          this.resolveWaiters();
          return;
        } catch (error) {
          this.runtimeConnection.detach(installedGeneration);
          throw error;
        }
      } catch (error) {
        if (!this.isCurrent(attemptScope, epoch)) return;
        // The server may have stopped: prepare again, which starts it if it is not running.
        if (phase !== 'connecting') this.target = undefined;
        // A Connect or Retry that arrived during this attempt's awaits gets an attempt of its own
        // now, before any outcome below could pause or block the Host over it.
        if (this.explicitRequested) continue;
        const issue = translateHostPreparationError(this.options.host, phase, error);
        if (error instanceof WorkspaceServerProvisionError && error.manualRecovery) {
          this.runtimePolicy = { kind: 'paused', reason: 'failed', issue };
          this.publish({ kind: 'paused', reason: 'failed', issue });
          this.rejectWaiters(issue);
          return;
        }
        if (isBlocked(error, issue)) {
          if (phase !== 'connecting') this.runtimePolicy = { kind: 'blocked', issue };
          this.publish({
            kind: 'blocked',
            layer: phase === 'connecting' ? 'ssh' : 'runtime',
            issue,
          });
          this.rejectWaiters(issue);
          return;
        }
        // The SSH probe answering is evidence that the link still carries data and only the
        // workspace server is slow to answer (e.g. after a wedge): retry it sooner.
        let linkAlive = false;
        if (phase !== 'connecting' && this.options.ssh.connected()) {
          const probe = await this.probeSsh(signal);
          linkAlive = probe.healthy;
          if (!this.isCurrent(attemptScope, epoch)) return;
          if (!linkAlive) {
            this.info('Host SSH connection reset', {
              reason: 'channel-establishment-failed',
              phase,
              attempt,
            });
            this.resetSsh();
          }
        }
        if (!this.isCurrent(attemptScope, epoch)) return;
        if (this.explicitRequested) continue;
        const scheduled = this.retrySchedule.delayFor(attempt - 1);
        const outageMs = this.clock.now() - (this.episode?.startedAt ?? startedAt);
        const early =
          outageMs < (this.options.earlyOutageWindowMs ?? DEFAULT_EARLY_OUTAGE_WINDOW_MS);
        const cap = Math.min(
          linkAlive
            ? (this.options.liveLinkRetryCapMs ?? DEFAULT_LIVE_LINK_RETRY_CAP_MS)
            : Infinity,
          early
            ? (this.options.earlyOutageRetryCapMs ?? DEFAULT_EARLY_OUTAGE_RETRY_CAP_MS)
            : Infinity
        );
        // A capped delay keeps its own jitter below the cap, so Hosts that lose access together
        // do not all retry in lockstep at exactly the cap.
        const delay =
          scheduled === undefined || scheduled <= cap
            ? scheduled
            : Math.floor(cap * (1 - CAPPED_RETRY_JITTER * (this.options.random ?? Math.random)()));
        if (delay === undefined) {
          this.runtimePolicy = { kind: 'paused', reason: 'failed', issue };
          this.publish({ kind: 'paused', reason: 'failed', issue });
          this.rejectWaiters(issue);
          return;
        }
        this.publish({
          kind: 'recovering',
          phase,
          attempt,
          issue,
          nextAttemptAt: this.wallNow() + delay,
        });
        try {
          await this.clock.sleep(delay, { signal, unref: true });
        } catch {
          return;
        }
      }
    }
  }

  private scheduleHealth(): void {
    if (
      this.timer?.active ||
      !this.options.intent.enabled() ||
      this.systemSuspended ||
      this.scope.disposed
    )
      return;
    // While a sample is unanswered within budget, sample again at once: the budgets, not the
    // interval, decide how long the channel may stay in doubt.
    const delay = this.suspect ? 0 : (this.options.healthIntervalMs ?? DEFAULT_HEALTH_INTERVAL_MS);
    const dueAt = this.clock.now() + delay;
    this.timerDueAt = dueAt;
    this.timer = this.clock.schedule(
      delay,
      () => {
        this.timer = undefined;
        this.timerDueAt = undefined;
        // Firing far past due means the event loop was paused (sleep): treat as resume.
        if (
          this.clock.now() - dueAt >
          (this.options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS)
        ) {
          this.resume();
        } else this.revalidate('timer');
      },
      { unref: true }
    );
  }

  private wait(kind: Waiter['kind'], signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.scope.disposed || !this.options.intent.enabled())
      return Promise.reject(new Error('Host is disconnected'));
    const state = peek(this.state);
    if (kind === 'runtime' && (this.runtimePaused || !this.runtimeWanted)) {
      return Promise.reject(this.runtimeUnavailable('Host runtime is not being maintained'));
    }
    if (this.usable(kind)) return Promise.resolve();
    if (state.kind === 'blocked' && (kind === 'runtime' || state.layer === 'ssh'))
      return Promise.reject(state.issue);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.waiters.delete(waiter);
        signal?.removeEventListener('abort', abort);
      };
      const waiter: Waiter = {
        kind,
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      const abort = () => waiter.reject(signal?.reason);
      this.waiters.add(waiter);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  private usable(kind: Waiter['kind']): boolean {
    return (
      !this.systemSuspended &&
      (kind === 'ssh'
        ? this.options.ssh.connected()
        : peek(this.state).kind === 'ready' && this.runtimeConnection.connected)
    );
  }
  private resolveWaiters(): void {
    for (const waiter of this.waiters) if (this.usable(waiter.kind)) waiter.resolve();
  }
  private rejectWaiters(error: unknown, kind?: Waiter['kind']): void {
    for (const waiter of this.waiters) if (!kind || waiter.kind === kind) waiter.reject(error);
  }
  private resetSsh(): void {
    this.resettingSsh = true;
    try {
      this.options.ssh.reset();
    } finally {
      this.resettingSsh = false;
    }
  }
  private cancel(): void {
    this.epoch += 1;
    const active = this.active;
    this.active = undefined;
    void active?.dispose(new Error('Host connection attempt superseded'));
    if (active) this.options.runtime.cancel();
    void this.timer?.dispose();
    this.timer = undefined;
    this.timerDueAt = undefined;
  }
  private isCurrent(attemptScope: Scope, epoch: number): boolean {
    return (
      this.active === attemptScope &&
      this.epoch === epoch &&
      !attemptScope.disposed &&
      !this.scope.disposed
    );
  }
  private publish(state: HostConnectionState): void {
    if (
      this.runtimePolicy.kind === 'paused' &&
      (state.kind === 'idle' || state.kind === 'checking' || state.kind === 'ready')
    ) {
      state = {
        kind: 'paused',
        reason: this.runtimePolicy.reason,
        issue: this.runtimePolicy.issue,
      };
    }
    this.stateCell.set(state);
    this.options.log?.(state, {
      host: this.options.host,
      cause: this.lastCause,
      epoch: this.epoch,
      wireGeneration: this.runtimeConnection.generation,
      lastValidatedAt: this.lastValidatedAt,
    });
  }
}

function seconds(ms: number): number {
  return Math.round(ms / 100) / 10;
}

function isBlocked(error: unknown, issue: RuntimeResolveError): boolean {
  const visited = new Set<unknown>();
  for (
    let current = error;
    current instanceof Error && !visited.has(current);
    current = current.cause
  ) {
    visited.add(current);
    if (
      current instanceof SshConnectionFailure &&
      ['authentication', 'configuration', 'host-key'].includes(current.kind)
    )
      return true;
  }
  return (
    issue.type !== 'host-unavailable' ||
    !['offline', 'connection-failed', 'runtime-unavailable', 'daemon-start-failed'].includes(
      issue.reason
    )
  );
}

function projectAvailability(state: HostConnectionState): HostAvailabilityState {
  let availability: HostAvailabilityState;
  switch (state.kind) {
    case 'paused':
      availability =
        state.reason === 'operation'
          ? { kind: 'preparing', phase: 'provisioning', attempt: 1 }
          : { kind: 'unavailable', recovery: 'manual', issue: state.issue };
      break;
    case 'ready':
      availability = state.slow
        ? { kind: 'ready', generation: state.generation, slow: true }
        : { kind: 'ready', generation: state.generation };
      break;
    case 'stopped':
      availability = { kind: 'suspended', reason: 'user-disconnected' };
      break;
    case 'idle':
      availability = { kind: 'unavailable', recovery: 'eligible' };
      break;
    case 'blocked':
      availability = { kind: 'unavailable', recovery: 'blocked', issue: state.issue };
      break;
    case 'checking':
      availability = { kind: 'preparing', phase: 'checking', attempt: 1 };
      break;
    default:
      availability =
        state.nextAttemptAt !== undefined
          ? {
              kind: 'unavailable',
              recovery: 'waiting',
              nextAttemptAt: state.nextAttemptAt,
              issue: state.issue,
            }
          : { kind: 'preparing', phase: state.phase, attempt: state.attempt };
  }
  return availability;
}

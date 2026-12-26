import { err, ok, type Result } from '@emdash/shared';
import { createScope, KeyedMutex, type Scope } from '@emdash/shared/concurrency';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import { systemClock, type Clock, type TimerHandle } from '@emdash/shared/scheduling';
import { LiveLogSource } from '@emdash/wire/live';
import { type LeasedLiveModelProvider, type LiveSource } from '@emdash/wire/rpc';
import { cell, expose, peek, type Cell } from '@emdash/wire/state';
import type { IExecutionContext } from '#primitives/exec/api';
import { resourceKeyFromFileRef } from '#primitives/path/api';
import type {
  ResolvedShellProfile,
  TerminalShellAvailability,
  TerminalShellId,
  TerminalShellResolver,
} from '#primitives/terminal-shell/api';
import {
  terminalsContract,
  type KillTmuxSessionsInput,
  type ShellAvailabilityFailedError,
  type StartTerminalInput,
  type StartTerminalSpec,
  type TerminalDevServer,
  type TerminalKey,
  type TerminalNotFoundError,
  type TerminalRuntimeError,
  type TerminalSessionState,
  type TerminalStartFailedError,
} from '#runtimes/terminals/api';
import {
  SessionGitCredentialChannels,
  type ReleaseGitCredentialChannel,
} from '#services/git-credential-channels/node';
import { createPreviewTracker, type TerminalPortProbe } from '#services/preview-detection/node';
import {
  buildTerminalEnv,
  findTmuxSessionNamesByIdentity,
  killTmuxSession,
  makeLegacyTmuxSessionName,
  makeTmuxSessionName,
  resolveTmuxSession,
  resolveLocalPtySpawn,
  PtyRegistry,
  type PtyProcess,
  type PtySession,
  type PtySpawner,
  workspaceLabel,
  XTERM_PTY_DEFAULT_ENV,
} from '#services/pty/api';
import type {
  ActivityFields,
  DeactivationCause,
  IdlePolicyConfig,
  SessionLifecycle,
  SessionSnapshotJudgment,
} from '#services/session-lifecycle/api';
import { createSessionLifecycle } from '#services/session-lifecycle/node';
import type { UserShellEnv } from '#services/shell-env/api';

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
/**
 * How long a kill waits for a starting tmux client to attach. The launcher creates its session
 * in a subshell that ignores signals, so ending the client before it attaches leaves a session
 * that appears only after the kill has looked for it.
 */
export const TMUX_LAUNCH_TIMEOUT_MS = 5_000;

type SessionsCell = Cell<Record<string, TerminalSessionState>>;
type DevServersCell = Cell<Record<string, TerminalDevServer>>;

export type TerminalsRuntimeOptions = {
  spawner: PtySpawner;
  userEnv: () => Promise<UserShellEnv>;
  createExecutionContext?: (env: UserShellEnv) => IExecutionContext;
  scope?: Scope;
  clock?: Clock;
  portProbe?: TerminalPortProbe;
  lifecycle?: TerminalsRuntimeLifecycleOptions;
  createShellResolver?: (env: UserShellEnv) => TerminalShellResolver;
  /** Returns a session's Git credential channel to the desktop once no session holds it. */
  releaseGitCredentialChannel?: ReleaseGitCredentialChannel;
  logger?: Logger;
};

export type TerminalsRuntimeLifecycleOptions = {
  terminal?: IdlePolicyConfig;
  sweepIntervalMs?: number;
};

export class TerminalsRuntime {
  private readonly sessionsList: SessionsCell = cell({});
  private readonly devServersList: DevServersCell = cell({});
  readonly sessionsHost: LeasedLiveModelProvider<typeof terminalsContract.sessions> = expose(
    terminalsContract.sessions,
    { list: this.sessionsList },
    { publish: { list: 'diff' } }
  );
  readonly devServersHost: LeasedLiveModelProvider<typeof terminalsContract.devServers> = expose(
    terminalsContract.devServers,
    { list: this.devServersList },
    { publish: { list: 'diff' } }
  );

  private readonly registry: PtyRegistry;
  private readonly loadUserEnv: () => Promise<UserShellEnv>;
  private readonly createExecutionContext: ((env: UserShellEnv) => IExecutionContext) | undefined;
  private readonly scope: Scope;
  private readonly clock: Clock;
  private readonly createShellResolver: ((env: UserShellEnv) => TerminalShellResolver) | undefined;
  private readonly logger: Logger;
  private readonly lifecycle: SessionLifecycle;
  private readonly logs = new Map<string, LiveLogSource>();
  private readonly sessionKeys = new Map<string, TerminalKey>();
  private readonly interactiveConfigs = new Map<string, StartTerminalSpec>();
  private readonly startCounts = new Map<string, number>();
  private readonly previewTracker: ReturnType<
    typeof createPreviewTracker<TerminalKey, TerminalDevServer>
  >;
  private readonly gitCredentialChannels: SessionGitCredentialChannels;
  private readonly startMutex = new KeyedMutex();
  /** Specs of the starts requested but not finished, by session key; a kill waits for them. */
  private readonly pendingStarts = new Map<string, StartTerminalSpec[]>();
  /** Tmux clients that have neither attached to their session nor exited, by session key. */
  private readonly tmuxLaunches = new Map<string, Promise<void>>();

  constructor(options: TerminalsRuntimeOptions) {
    this.registry = new PtyRegistry(options.spawner, {
      onSessionChanged: (key, session) => this.syncSession(key, session),
    });
    this.loadUserEnv = options.userEnv;
    this.createExecutionContext = options.createExecutionContext;
    this.scope = options.scope ?? createScope({ label: 'terminals-runtime' });
    this.clock = options.clock ?? systemClock;
    this.createShellResolver = options.createShellResolver;
    this.logger = options.logger ?? noopLogger;
    this.gitCredentialChannels = new SessionGitCredentialChannels(
      options.releaseGitCredentialChannel ?? (async () => {}),
      this.logger
    );
    this.previewTracker = createPreviewTracker({
      list: this.devServersList,
      portProbe: options.portProbe,
      now: () => this.clock.now(),
      keyId: (key) => sessionKeyFor(key),
      record: (key, server, detectedAt) => ({
        key,
        protocol: server.protocol,
        host: server.host,
        port: server.port,
        urlPath: server.urlPath,
        detectedAt,
      }),
    });
    this.lifecycle = createSessionLifecycle({
      name: 'TerminalsRuntime',
      logger: this.logger,
      clock: this.clock,
      scope: this.scope,
      // User shells never idle out by default; the sweeper is policy-inert by design.
      idlePolicy: options.lifecycle?.terminal ?? { kind: 'always' },
      ...(options.lifecycle?.sweepIntervalMs !== undefined
        ? { sweepIntervalMs: options.lifecycle.sweepIntervalMs }
        : {}),
      entries: () => this.sessionKeys.keys(),
      snapshot: (sessionKey) => this.lifecycleSnapshot(sessionKey),
      syncListEntry: (sessionKey, activity) => this.syncActivity(sessionKey, activity),
      deactivate: (sessionKey, cause) => this.killSession(sessionKey, cause),
      evictSteps: [
        { name: 'preview-detection', run: (key) => this.previewTracker.close(key) },
        {
          name: 'pty-registry',
          run: (key) => {
            this.registry.dispose(key);
          },
        },
        { name: 'git-credential-channel', run: (key) => this.gitCredentialChannels.release(key) },
        {
          name: 'tmux-launch',
          run: (key) => {
            this.tmuxLaunches.delete(key);
          },
        },
        {
          name: 'output-log',
          run: (key) => {
            this.logs.delete(key);
          },
        },
        {
          name: 'session-key',
          run: (key) => {
            this.sessionKeys.delete(key);
          },
        },
        {
          name: 'interactive-config',
          run: (key) => {
            this.interactiveConfigs.delete(key);
          },
        },
        {
          name: 'start-count',
          run: (key) => {
            this.startCounts.delete(key);
          },
        },
        { name: 'sessions-list-entry', run: (key) => this.removeSessionListEntry(key) },
      ],
    });
    this.scope.add(() => this.dispose());
  }

  start(input: StartTerminalInput): Promise<Result<void, TerminalStartFailedError>> {
    // Hydrates can overlap; one start at a time decides whether to attach or spawn, so a
    // second spawn never replaces the shell the first just started.
    const sessionKey = sessionKeyFor(input.key);
    const pending = this.pendingStarts.get(sessionKey) ?? [];
    this.pendingStarts.set(sessionKey, [...pending, input.spec]);
    return this.gitCredentialChannels
      .handIn(input.spec.gitCredentials, () =>
        this.startMutex.runExclusive(sessionKey, () => this.startExclusive(sessionKey, input))
      )
      .finally(() => {
        const remaining = [...(this.pendingStarts.get(sessionKey) ?? [])];
        remaining.splice(remaining.indexOf(input.spec), 1);
        if (remaining.length > 0) this.pendingStarts.set(sessionKey, remaining);
        else this.pendingStarts.delete(sessionKey);
      });
  }

  private async startExclusive(
    sessionKey: string,
    input: StartTerminalInput
  ): Promise<Result<void, TerminalStartFailedError>> {
    const existing = this.registry.get(sessionKey);
    // Attached: the live shell keeps the channel it started with.
    if (existing && !existing.exited) return ok(undefined);
    if (existing) {
      // Restart of a retained exited terminal: evict-then-create. The start
      // count survives eviction so the renderer still sees a restart, and so
      // does a tmux session's credential channel: the shell inside it may still
      // run with it, and `hold` below replaces it only if the start hands another.
      const startCount = this.startCounts.get(sessionKey) ?? 0;
      await this.gitCredentialChannels.keepThrough(sessionKey, () =>
        this.lifecycle.evict(sessionKey, { cause: 'restart' })
      );
      if (startCount > 0) this.startCounts.set(sessionKey, startCount);
    }

    this.sessionKeys.set(sessionKey, input.key);
    this.interactiveConfigs.set(sessionKey, input.spec);
    await this.gitCredentialChannels.hold(sessionKey, input.spec.gitCredentials);

    try {
      await this.spawnInteractiveTerminal(sessionKey, input.key, input.spec);
      return ok(undefined);
    } catch (error) {
      await this.lifecycle.evict(sessionKey, { cause: 'start-failed' });
      return err({
        type: 'terminal-start-failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async getShellAvailability(): Promise<
    Result<TerminalShellAvailability[], ShellAvailabilityFailedError>
  > {
    try {
      const shellResolver = await this.shellResolverFor();
      if (!shellResolver) {
        return err({
          type: 'shell-availability-failed',
          message: 'No shell resolver is configured for this terminals runtime',
        });
      }
      return ok(await shellResolver.getAvailability());
    } catch (error) {
      return err({
        type: 'shell-availability-failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  outputLog(key: TerminalKey): LiveSource {
    const source = this.logFor(key);
    const sessionKey = sessionKeyFor(key);
    return {
      snapshot: () => source.snapshot(),
      subscribe: (cb) => {
        this.lifecycle.attach(sessionKey);
        const unsubscribe = source.subscribe(cb);
        return () => {
          unsubscribe();
          this.lifecycle.detach(sessionKey);
        };
      },
    };
  }

  sendInput(key: TerminalKey, data: string): Result<void, TerminalNotFoundError> {
    const sessionKey = sessionKeyFor(key);
    if (!this.registry.write(sessionKey, data)) {
      return err({ type: 'not-found', message: `Terminal session '${key.id}' is not running` });
    }
    this.lifecycle.recordInput(sessionKey);
    return ok(undefined);
  }

  resize(key: TerminalKey, cols: number, rows: number): Result<void, TerminalNotFoundError> {
    const sessionKey = sessionKeyFor(key);
    if (!this.registry.resize(sessionKey, cols, rows)) {
      return err({ type: 'not-found', message: `Terminal session '${key.id}' is not running` });
    }
    this.sessionsList.update((previous) => {
      const session = previous[sessionKey];
      if (!session) return previous;
      return {
        ...previous,
        [sessionKey]: { ...session, cols, rows },
      };
    });
    return ok(undefined);
  }

  async kill(key: TerminalKey): Promise<Result<void, TerminalNotFoundError>> {
    const sessionKey = sessionKeyFor(key);
    // A start that has not registered its session yet still spawns it, so the kill queues
    // behind that start instead of reporting the terminal as missing. A start that fails
    // forgets its spec, which still tells the kill where the terminal's tmux session is.
    const racedStart = this.pendingStarts.get(sessionKey)?.at(-1);
    if (!this.sessionKeys.has(sessionKey) && !racedStart) {
      return err({ type: 'not-found', message: `Terminal session '${key.id}' is not running` });
    }
    await this.startMutex.runExclusive(sessionKey, () =>
      this.killSession(sessionKey, 'user', racedStart)
    );
    return ok(undefined);
  }

  async killTmuxSessions(
    input: KillTmuxSessionsInput
  ): Promise<Result<void, TerminalRuntimeError>> {
    if (process.platform === 'win32') return ok(undefined);
    await this.withExecutionContext(async (exec) => {
      const names = new Set<string>();
      for (const identity of input.sessionIdentities) {
        if (input.workspaceLabel) {
          names.add(makeTmuxSessionName(identity, input.workspaceLabel));
        }
        names.add(makeLegacyTmuxSessionName(identity));
      }
      try {
        const discovered = await findTmuxSessionNamesByIdentity(exec, input.sessionIdentities);
        for (const name of discovered.values()) names.add(name);
      } catch (error) {
        this.logger.warn('terminals: failed to discover tmux sessions; using deterministic names', {
          error: String(error),
        });
      }
      for (const name of names) await killTmuxSession(exec, name);
    });
    return ok(undefined);
  }

  dispose(): void {
    this.lifecycle.dispose();
    this.registry.killAll();
    this.logs.clear();
    this.previewTracker.dispose();
    void this.sessionsHost.dispose();
    void this.devServersHost.dispose();
  }

  /**
   * Full teardown for close/kill, sweeper deactivation, and workspace
   * deactivation (which arrives per key through `kill`). Process *exit* does
   * NOT come here — exited entries are retained with scrollback until close,
   * restart, or workspace deactivation.
   */
  private async killSession(
    sessionKey: string,
    cause: DeactivationCause,
    racedStart?: StartTerminalSpec
  ): Promise<void> {
    const launch = this.tmuxLaunches.get(sessionKey);
    if (launch) await this.tmuxLaunchSettled(sessionKey, launch);
    await this.killTmuxForSession(sessionKey, racedStart);
    await this.lifecycle.evict(sessionKey, { cause });
  }

  private async spawnInteractiveTerminal(
    sessionKey: string,
    key: TerminalKey,
    spec: StartTerminalSpec
  ): Promise<PtySession> {
    const log = this.logFor(key);
    const startCount = (this.startCounts.get(sessionKey) ?? 0) + 1;
    this.startCounts.set(sessionKey, startCount);
    this.sessionKeys.set(sessionKey, key);

    const userEnv = await this.loadUserEnv();
    const shellProfile = await this.resolveShellProfile(key, spec.shellIntent, userEnv);
    const env = buildTerminalEnv({
      // Host env and spec overrides win over the xterm defaults.
      baseEnv: { ...XTERM_PTY_DEFAULT_ENV, ...userEnv },
      shellProfile,
      overrides: spec.env,
      gitCredentials: spec.gitCredentials,
    });
    let tmux: { name: string; identity?: string } | undefined;
    if (spec.tmux && process.platform !== 'win32') {
      const resolvedTmux = await this.withExecutionContext((exec) =>
        resolveTmuxSession(exec, { identity: sessionKey, label: workspaceLabel(spec.cwd) })
      );
      if (!resolvedTmux) throw new Error('No tmux execution context is available');
      tmux = {
        name: resolvedTmux.name,
        identity: resolvedTmux.writeIdentity ? sessionKey : undefined,
      };
    }
    const resolved = resolveLocalPtySpawn({
      intent: {
        kind: 'interactive-shell',
        cwd: spec.cwd,
        shellProfile,
        shellSetup: spec.shellSetup,
        tmux,
      },
      platform: process.platform,
      env,
    });

    const tmuxBacked = Boolean(tmux);
    if (this.scope.disposed) throw new Error('Terminal runtime is closed');
    return await this.registry.create(
      sessionKey,
      {
        invocation: resolved.invocation,
        cwd: resolved.cwd,
        env: resolved.env,
        cols: spec.cols ?? DEFAULT_COLS,
        rows: spec.rows ?? DEFAULT_ROWS,
      },
      {
        output: log,
        tmux: tmuxBacked,
        onProcess: (process) => {
          if (tmuxBacked) this.trackTmuxLaunch(sessionKey, process);
        },
        onData: (chunk) => {
          this.lifecycle.recordOutput(sessionKey);
          this.previewTracker.sourceFor(key).emitData(chunk);
        },
        onExit: () => this.handleInteractiveExit(sessionKey, spec, tmuxBacked),
      }
    );
  }

  private handleInteractiveExit(
    sessionKey: string,
    spec: StartTerminalSpec,
    tmuxBacked: boolean
  ): void {
    this.previewTracker.close(sessionKey);
    // The exited entry is retained for its scrollback, but no process uses the
    // channel anymore; a restart starts with a new one. A tmux client's exit
    // (e.g. a detach) leaves the shell inside running with it, so the session
    // keeps it until it is killed or evicted.
    if (!tmuxBacked) {
      void this.gitCredentialChannels.releaseExited(sessionKey, spec.gitCredentials);
    }
  }

  private async resolveShellProfile(
    key: TerminalKey,
    intent: TerminalShellId | undefined,
    userEnv: UserShellEnv
  ): Promise<ResolvedShellProfile | undefined> {
    const shellResolver = await this.shellResolverFor(userEnv);
    if (!intent || !shellResolver) return undefined;
    return await shellResolver.resolveWithSystemFallback({
      intent,
      onFallback: (event) =>
        this.logger.warn('terminals: falling back to system shell', {
          terminalId: key.id,
          shell: event.shell,
          message: event.message,
        }),
    });
  }

  /**
   * A tmux client prints nothing until it attaches, and exits when its launcher fails, so
   * its first output or its exit marks the end of the launch.
   */
  private trackTmuxLaunch(sessionKey: string, process: PtyProcess): void {
    const launch = new Promise<void>((resolve) => {
      process.onData(() => resolve());
      process.onExit(() => resolve());
    });
    this.tmuxLaunches.set(sessionKey, launch);
    void launch.then(() => {
      if (this.tmuxLaunches.get(sessionKey) === launch) this.tmuxLaunches.delete(sessionKey);
    });
  }

  /** Resolves once the session's tmux client has attached or exited, or the wait runs out. */
  private async tmuxLaunchSettled(sessionKey: string, launch: Promise<void>): Promise<void> {
    let timer: TimerHandle | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = this.clock.schedule(TMUX_LAUNCH_TIMEOUT_MS, () => resolve(true), { unref: true });
    });
    const expired = await Promise.race([launch.then(() => false), timedOut]);
    timer?.dispose();
    if (expired) {
      this.logger.warn('terminals: tmux client did not attach before its terminal was killed', {
        sessionKey,
      });
    }
  }

  private async killTmuxForSession(
    sessionKey: string,
    racedStart?: StartTerminalSpec
  ): Promise<void> {
    const config = this.interactiveConfigs.get(sessionKey) ?? racedStart;
    if (!config?.tmux || process.platform === 'win32') return;
    await this.withExecutionContext(async (exec) => {
      const resolved = await resolveTmuxSession(exec, {
        identity: sessionKey,
        label: workspaceLabel(config.cwd),
      });
      if (resolved.exists) await killTmuxSession(exec, resolved.name);
    });
  }

  private async shellResolverFor(
    userEnv?: UserShellEnv
  ): Promise<TerminalShellResolver | undefined> {
    return this.createShellResolver?.(userEnv ?? (await this.loadUserEnv()));
  }

  private async withExecutionContext<T>(
    operation: (exec: IExecutionContext) => Promise<T>
  ): Promise<T | undefined> {
    if (!this.createExecutionContext) return;

    const exec = this.createExecutionContext(await this.loadUserEnv());
    try {
      return await operation(exec);
    } finally {
      exec.dispose();
    }
  }

  private logFor(key: TerminalKey): LiveLogSource {
    const id = sessionKeyFor(key);
    let log = this.logs.get(id);
    if (!log) {
      log = new LiveLogSource();
      this.logs.set(id, log);
    }
    return log;
  }

  private syncSession(key: string, session: PtySession | null): void {
    this.sessionsList.update((previous) => {
      if (!session) {
        this.previewTracker.close(key);
        const existing = previous[key];
        if (!existing) return previous;
        return {
          ...previous,
          [key]: {
            ...existing,
            status: 'exited',
            exitedAt: existing.exitedAt ?? this.clock.now(),
          },
        };
      }
      const terminalKey = this.sessionKeys.get(key);
      if (!terminalKey) return previous;
      const exit = session.exitStatus ?? undefined;
      const existing = previous[key];
      const activity = this.lifecycle.activity(key);
      const state: TerminalSessionState = {
        key: terminalKey,
        status: session.exited ? 'exited' : 'running',
        startCount: this.startCounts.get(key) ?? existing?.startCount ?? 1,
        tmux: this.interactiveConfigs.get(key)?.tmux,
        pid: session.getPid() || undefined, // ConPTY reports 0 until connected.
        cols: session.spec.cols,
        rows: session.spec.rows,
        startedAt: session.startedAt,
        exitedAt: session.exited ? (existing?.exitedAt ?? this.clock.now()) : undefined,
        lastInputAt: activity.lastInputAt ?? existing?.lastInputAt,
        lastOutputAt: activity.lastOutputAt ?? existing?.lastOutputAt,
        exit:
          exit !== undefined
            ? {
                exitCode: exit.exitCode,
                signal: exit.signal,
              }
            : undefined,
      };
      return {
        ...previous,
        [key]: state,
      };
    });
  }

  private syncActivity(sessionKey: string, activity: ActivityFields): void {
    this.sessionsList.update((previous) => {
      const session = previous[sessionKey];
      if (!session) return previous;
      return {
        ...previous,
        [sessionKey]: {
          ...session,
          lastInputAt: activity.lastInputAt ?? session.lastInputAt,
          lastOutputAt: activity.lastOutputAt ?? session.lastOutputAt,
        },
      };
    });
  }

  private lifecycleSnapshot(sessionKey: string): SessionSnapshotJudgment | null {
    const session = peek(this.sessionsList)[sessionKey];
    if (!session || session.status !== 'running') return null;
    return { running: true, busy: false };
  }

  private removeSessionListEntry(sessionKey: string): void {
    this.sessionsList.update((previous) => omitKey(previous, sessionKey));
  }
}

function sessionKeyFor(key: TerminalKey): string {
  return `${resourceKeyFromFileRef(key.workspace)}:${key.id}`;
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _removed, ...rest } = record;
  return rest;
}

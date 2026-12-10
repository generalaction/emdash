import crypto from 'node:crypto';
import { err, ok, type Result } from '@emdash/shared';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import { stripBelTerminatedOsc } from '@emdash/shared/util';
import { LiveLogSource } from '@emdash/wire/live';
import type { LeasedLiveModelProvider, LiveSource } from '@emdash/wire/rpc';
import { cell, expose, family, peek, type Cell } from '@emdash/wire/state';
import { createPathProfile, nativePathIdentityKey, type PathProfile } from '#primitives/path/api';
import {
  wireTerminalUrlDetector,
  type DetectedPreviewUrl,
  type TerminalPortProbe,
} from '#services/preview-detection/node';
import {
  buildTerminalEnv,
  logLocalPtySpawnWarnings,
  PtyCreateCancelledError,
  PtyRegistry,
  resolveLocalPtySpawn,
  type PtySpawner,
} from '#services/pty/api';
import { resolveTerminalShell } from '#services/pty/node';
import type { UserShellEnv } from '#services/shell-env/api';
import { scriptsContract } from '../api/contract';
import type { ScriptRunNotFoundError, StartScriptRunError } from '../api/errors';
import type {
  ScriptDevServer,
  ScriptDevServerList,
  ScriptKind,
  ScriptRunInput,
  ScriptRunKey,
  ScriptRunResizeInput,
  ScriptRunState,
  ScriptRuns,
  StartScriptRunInput,
  StopScriptRunInput,
  WaitScriptRunInput,
} from '../api/schemas';
import { buildScriptEnv } from './env';

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const OUTPUT_TAIL_CAP = 16 * 1024;

export type ScriptsRuntimeOptions = {
  spawner: PtySpawner;
  userEnv: () => Promise<UserShellEnv>;
  /** Test seam for the dev-server URL detector's port liveness probe. */
  portProbe?: TerminalPortProbe;
  now?: () => number;
  logger?: Logger;
  platform?: NodeJS.Platform;
};

type PreviewSource = {
  emitData(chunk: string): void;
  emitExit(): void;
  dispose(): void;
};

type ActiveRun = {
  runId: string;
  settled: Promise<ScriptRunState>;
  timer: NodeJS.Timeout | null;
  stopRequested: boolean;
  timedOut: boolean;
  kill: () => void;
  /** Settles the run as cancelled when a newer start replaces its session. */
  settleReplaced: () => void;
};

/**
 * The single script execution plane (spec: activation-scripts-via-terminals). Owns
 * script runs end-to-end: PTY spawning via the shared PTY services, a
 * per-(workspace, script) guard, per-run timeouts, an explicit stop verb,
 * provenance attribution, and transient result retention (last run per key, all
 * in-memory). Runs are detached from the starting caller — they die only on stop,
 * self-exit, or host shutdown. No idle sweeping: a dev-server `run` script keeps
 * running when every observer disconnects.
 */
export class ScriptsRuntime {
  private readonly runStates = family<{ workspacePath: string }, Cell<ScriptRuns>>(
    () => cell<ScriptRuns>({}),
    { name: 'script-run-states' }
  );
  readonly runsHost: LeasedLiveModelProvider<typeof scriptsContract.runs> = expose(
    scriptsContract.runs,
    {
      current: (key, scope) => {
        const identity = { workspacePath: this.workspaceStateKey(key.workspacePath) };
        scope.add(this.runStates.retain(identity));
        return this.runStates(identity);
      },
    }
  );
  private readonly devServersList: Cell<ScriptDevServerList> = cell({});
  readonly devServersHost: LeasedLiveModelProvider<typeof scriptsContract.devServers> = expose(
    scriptsContract.devServers,
    { list: this.devServersList },
    { publish: { list: 'diff' } }
  );

  private readonly registry: PtyRegistry;
  private readonly loadUserEnv: () => Promise<UserShellEnv>;
  private readonly portProbe: TerminalPortProbe | undefined;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly platform: NodeJS.Platform;
  private readonly pathProfile: PathProfile;
  private readonly logs = new Map<string, LiveLogSource>();
  private readonly active = new Map<string, ActiveRun>();
  private readonly previewSources = new Map<string, PreviewSource>();
  private disposed = false;

  constructor(options: ScriptsRuntimeOptions) {
    this.registry = new PtyRegistry(options.spawner);
    this.loadUserEnv = options.userEnv;
    this.portProbe = options.portProbe;
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? noopLogger;
    this.platform = options.platform ?? process.platform;
    this.pathProfile = createPathProfile({
      style: this.platform === 'win32' ? 'win32' : 'posix',
    });
  }

  async start(input: StartScriptRunInput): Promise<Result<ScriptRunState, StartScriptRunError>> {
    const runKey = runKeyFor(input, this.pathProfile);
    const runId = crypto.randomUUID();
    const shutdownMessage = 'Scripts runtime shut down';
    const cancelled = (message: string): Result<ScriptRunState, StartScriptRunError> => {
      const now = this.now();
      return ok({
        runId,
        script: input.script,
        provenance: input.provenance,
        status: 'cancelled',
        startedAt: now,
        finishedAt: now,
        outputTail: '',
        message,
      });
    };
    if (this.disposed) return cancelled(shutdownMessage);
    if (this.active.has(runKey)) {
      return err({
        type: 'run-in-flight',
        message: `Script '${input.script}' is already running for this workspace — stop it first`,
      });
    }

    const log = this.logFor(input);
    log.reseed();

    let outputTail = '';
    let resolveSettled: (state: ScriptRunState) => void;
    const settled = new Promise<ScriptRunState>((resolve) => {
      resolveSettled = resolve;
    });

    let session;
    try {
      // User-shell env + the host-derived EMDASH_* vars; deliberately no CI=1
      // injection (spec: env parity — a documented breaking change).
      const baseEnv = await this.loadUserEnv();
      const shellProfile = await resolveTerminalShell({
        intent: 'system',
        platform: this.platform,
        env: baseEnv,
      });
      if (this.disposed) return cancelled(shutdownMessage);
      const env = buildTerminalEnv({
        baseEnv,
        overrides: {
          ...(input.env ?? {}),
          ...buildScriptEnv(input.workspacePath, input.facts),
        },
      });
      const spec = spawnSpec({
        command: input.command,
        shellSetup: input.shellSetup,
        shellProfile,
        cwd: input.workspacePath,
        env,
        cols: input.cols ?? DEFAULT_COLS,
        rows: input.rows ?? DEFAULT_ROWS,
        platform: this.platform,
        logger: this.logger,
      });
      // An older start of this script may have become active while this one resolved its env.
      // The create below disposes that run's session, which suppresses its exit, so settle the
      // run here; nothing is awaited between this and the create.
      const replaced = this.active.get(runKey);
      if (replaced) {
        this.active.delete(runKey);
        replaced.settleReplaced();
      }
      session = await this.registry.create(runKey, spec, {
        output: log,
        onData: (chunk) => {
          outputTail = appendOutputTail(outputTail, chunk);
          this.updateRun(input, runId, (run) => ({ ...run, outputTail }));
          this.previewSourceFor(input).emitData(chunk);
        },
        onExit: (info) => {
          this.closePreviewSource(runKey);
          const run = this.active.get(runKey);
          if (run?.runId === runId) {
            if (run.timer) clearTimeout(run.timer);
            this.active.delete(runKey);
          }
          const finishedAt = this.now();
          this.updateRun(input, runId, (current) => {
            const next: ScriptRunState = {
              ...current,
              status: run?.stopRequested
                ? 'cancelled'
                : run?.timedOut
                  ? 'timed-out'
                  : info.exitCode === 0 && info.signal === null
                    ? 'succeeded'
                    : 'failed',
              finishedAt,
              exitCode: info.exitCode,
              signal: info.signal,
              outputTail,
              message: run?.stopRequested
                ? 'Stopped'
                : run?.timedOut
                  ? `Timed out after ${input.timeoutMs}ms`
                  : info.exitCode === 0 && info.signal === null
                    ? undefined
                    : info.signal !== null
                      ? `Exited with signal ${info.signal}`
                      : `Exited with code ${info.exitCode ?? 'unknown'}`,
            };
            resolveSettled(next);
            return next;
          });
        },
      });
    } catch (error) {
      if (error instanceof PtyCreateCancelledError && error.reason === 'replaced') {
        return cancelled('Replaced by a newer run');
      }
      if (this.disposed || error instanceof PtyCreateCancelledError) {
        return cancelled(shutdownMessage);
      }
      return err({
        type: 'spawn-failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
    if (this.disposed) return cancelled(shutdownMessage);

    const activeRun: ActiveRun = {
      runId,
      settled,
      timer: null,
      stopRequested: false,
      timedOut: false,
      kill: () => session.kill(),
      settleReplaced: () => {
        if (activeRun.timer) clearTimeout(activeRun.timer);
        this.closePreviewSource(runKey);
        const finishedAt = this.now();
        this.updateRun(input, runId, (current) => {
          const next: ScriptRunState = {
            ...current,
            status: 'cancelled',
            finishedAt,
            outputTail,
            message: 'Replaced by a newer run',
          };
          resolveSettled(next);
          return next;
        });
      },
    };
    if (input.timeoutMs !== undefined) {
      activeRun.timer = setTimeout(() => {
        activeRun.timedOut = true;
        this.logger.info?.(
          `script '${input.script}' timed out after ${input.timeoutMs}ms — killing`,
          { workspacePath: input.workspacePath }
        );
        session.kill();
      }, input.timeoutMs);
    }
    this.active.set(runKey, activeRun);

    const initial: ScriptRunState = {
      runId,
      script: input.script,
      provenance: input.provenance,
      status: 'running',
      startedAt: this.now(),
      pid: session.getPid(),
      outputTail: '',
    };
    this.runStates({ workspacePath: this.workspaceStateKey(input.workspacePath) }).update(
      (previous) => ({
        ...previous,
        [input.script]: initial,
      })
    );
    return ok(initial);
  }

  async wait(input: WaitScriptRunInput): Promise<Result<ScriptRunState, ScriptRunNotFoundError>> {
    const runKey = runKeyFor(input, this.pathProfile);
    const active = this.active.get(runKey);
    if (active && (input.runId === undefined || active.runId === input.runId)) {
      return ok(await active.settled);
    }
    const last = this.lastRun(input);
    if (last && (input.runId === undefined || last.runId === input.runId)) {
      return ok(last);
    }
    return err({
      type: 'not-found',
      message: `No run for script '${input.script}' in this workspace`,
    });
  }

  stop(input: StopScriptRunInput): Result<void, ScriptRunNotFoundError> {
    const runKey = runKeyFor(input, this.pathProfile);
    const active = this.active.get(runKey);
    if (!active) {
      return err({
        type: 'not-found',
        message: `Script '${input.script}' is not running for this workspace`,
      });
    }
    active.stopRequested = true;
    if (active.timer) clearTimeout(active.timer);
    active.kill();
    return ok(undefined);
  }

  sendInput(input: ScriptRunInput): Result<void, ScriptRunNotFoundError> {
    if (!this.registry.write(runKeyFor(input, this.pathProfile), input.data)) {
      return err(notRunning(input.script));
    }
    return ok(undefined);
  }

  resize(input: ScriptRunResizeInput): Result<void, ScriptRunNotFoundError> {
    if (!this.registry.resize(runKeyFor(input, this.pathProfile), input.cols, input.rows)) {
      return err(notRunning(input.script));
    }
    return ok(undefined);
  }

  outputLog(key: ScriptRunKey): LiveSource {
    return this.logFor(key);
  }

  dispose(): void {
    this.disposed = true;
    for (const run of this.active.values()) {
      if (run.timer) clearTimeout(run.timer);
    }
    this.registry.killAll();
    this.active.clear();
    this.logs.clear();
    for (const source of this.previewSources.values()) source.dispose();
    this.previewSources.clear();
    void this.runsHost.dispose();
    void this.devServersHost.dispose();
    void this.runStates.dispose();
  }

  private updateRun(
    key: ScriptRunKey,
    runId: string,
    update: (current: ScriptRunState) => ScriptRunState
  ): void {
    // PTY data/exit events may arrive after killAll returns. The state family is
    // already gone during shutdown, so those late callbacks are intentionally inert.
    if (this.disposed) return;
    this.runStates({ workspacePath: this.workspaceStateKey(key.workspacePath) }).update(
      (previous) => {
        const current = previous[key.script];
        // A newer run may have replaced this one; never clobber it with stale data.
        if (!current || current.runId !== runId) return previous;
        return { ...previous, [key.script]: update(current) };
      }
    );
  }

  private lastRun(key: ScriptRunKey): ScriptRunState | undefined {
    return peek(this.runStates({ workspacePath: this.workspaceStateKey(key.workspacePath) }))[
      key.script
    ];
  }

  private logFor(key: ScriptRunKey): LiveLogSource {
    const id = runKeyFor(key, this.pathProfile);
    let log = this.logs.get(id);
    if (!log) {
      log = new LiveLogSource();
      this.logs.set(id, log);
    }
    return log;
  }

  /** Same detection interactive terminals get: URLs in run output become dev servers. */
  private previewSourceFor(key: ScriptRunKey): PreviewSource {
    const runKey = runKeyFor(key, this.pathProfile);
    const existing = this.previewSources.get(runKey);
    if (existing) return existing;

    const dataHandlers: Array<(chunk: string) => void> = [];
    const exitHandlers: Array<() => void> = [];
    const stopDetector = wireTerminalUrlDetector({
      pty: {
        onData(handler) {
          dataHandlers.push(handler);
        },
        onExit(handler) {
          exitHandlers.push(handler);
        },
      },
      ...(this.portProbe ? { portProbe: this.portProbe } : {}),
      onDetected: (server) => this.upsertDevServer(runKey, key, server),
      onSourceClosed: (event) => {
        if (event.reason === 'local-probe-failed') {
          this.devServersList.update((previous) =>
            omitKey(previous, devServerKeyFor(runKey, event.server))
          );
        } else {
          this.pruneDevServers(runKey);
        }
      },
    });

    const source: PreviewSource = {
      emitData(chunk) {
        for (const handler of dataHandlers) handler(chunk);
      },
      emitExit() {
        for (const handler of exitHandlers) handler();
      },
      dispose: stopDetector,
    };
    this.previewSources.set(runKey, source);
    return source;
  }

  private closePreviewSource(runKey: string): void {
    const source = this.previewSources.get(runKey);
    if (source) {
      source.emitExit();
      source.dispose();
      this.previewSources.delete(runKey);
    }
    this.pruneDevServers(runKey);
  }

  private upsertDevServer(runKey: string, key: ScriptRunKey, server: DetectedPreviewUrl): void {
    const record: ScriptDevServer = {
      key,
      protocol: server.protocol,
      host: server.host,
      port: server.port,
      urlPath: server.urlPath,
      detectedAt: this.now(),
    };
    this.devServersList.update((previous) => ({
      ...previous,
      [devServerKeyFor(runKey, server)]: record,
    }));
  }

  private pruneDevServers(runKey: string): void {
    const prefix = `${runKey}:`;
    this.devServersList.update((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([id]) => !id.startsWith(prefix)))
    );
  }

  private workspaceStateKey(workspacePath: string): string {
    return nativePathIdentityKey(workspacePath, this.pathProfile);
  }
}

function devServerKeyFor(runKey: string, server: DetectedPreviewUrl): string {
  return `${runKey}:${server.protocol}:${server.port}`;
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _removed, ...rest } = record;
  return rest;
}

function runKeyFor(key: ScriptRunKey, profile: PathProfile): string {
  return `${nativePathIdentityKey(key.workspacePath, profile)}\u0000${key.script}`;
}

function notRunning(script: ScriptKind): ScriptRunNotFoundError {
  return {
    type: 'not-found',
    message: `Script '${script}' is not running for this workspace`,
  };
}

function spawnSpec(input: {
  command: string;
  shellSetup: string;
  shellProfile: Awaited<ReturnType<typeof resolveTerminalShell>>;
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  platform: NodeJS.Platform;
  logger: Logger;
}) {
  const resolved = resolveLocalPtySpawn({
    intent: {
      kind: 'run-command',
      cwd: input.cwd,
      command: { kind: 'shell-line', commandLine: input.command },
      shellSetup: input.shellSetup || undefined,
      shellProfile: input.shellProfile,
    },
    platform: input.platform,
    env: input.env,
  });
  logLocalPtySpawnWarnings('ScriptsRuntime', resolved.warnings, { cwd: input.cwd }, input.logger);
  return {
    invocation: resolved.invocation,
    cwd: input.cwd,
    env: resolved.env,
    cols: input.cols,
    rows: input.rows,
  };
}

// stripBelTerminatedOsc replaces /\x1b\][^\x07]*\x07/g, which is quadratic on output such as
// `ESC ] x` repeated with no BEL. The other passes are linear. Carriage returns are removed
// after the OSC passes here, unlike in the preview URL detector; the order affects the result.
export function stripTerminalControls(value: string): string {
  const withoutCsi = value.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  return stripBelTerminatedOsc(withoutCsi)
    .replace(/\x1b\][^\x1b]*\x1b\\/g, '')
    .replace(/\r/g, '');
}

function appendOutputTail(current: string, chunk: string): string {
  const next = current + stripTerminalControls(chunk);
  return next.length > OUTPUT_TAIL_CAP ? next.slice(-OUTPUT_TAIL_CAP) : next;
}

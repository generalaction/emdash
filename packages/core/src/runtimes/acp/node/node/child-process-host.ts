import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { recordSpawn } from '@emdash/shared/perf';
import type { CommandSpec } from '#primitives/exec/api';
import {
  createChildProcessTreeTerminator,
  planExecutableLaunch,
  planShellLaunch,
  toChildProcessLaunch,
  withWindowsSafeExeSearchEnv,
  type FileExists,
  type ProcessTreeTerminator,
} from '#primitives/exec/node';
import type {
  AcpFs,
  AcpProcessHandle,
  AcpTerminalExit,
  AcpTerminalProcess,
} from '#runtimes/acp/api/transport';
import type { AcpRuntimeProcessHost } from '#runtimes/acp/node/runtime/types';

class ChildProcessHandle implements AcpProcessHandle {
  private readonly terminator: ProcessTreeTerminator;

  constructor(
    private readonly child: ReturnType<typeof spawn>,
    platform: NodeJS.Platform
  ) {
    this.terminator = createChildProcessTreeTerminator(child, {
      platform,
      processGroup: platform !== 'win32',
    });
  }

  get stdin() {
    if (!this.child.stdin) throw new Error('ChildAcpProcessHost: child has no stdin');
    return this.child.stdin;
  }

  get stdout() {
    if (!this.child.stdout) throw new Error('ChildAcpProcessHost: child has no stdout');
    return this.child.stdout;
  }

  get stderr() {
    return this.child.stderr ?? undefined;
  }

  get exitCode() {
    return this.child.exitCode;
  }

  onExit(cb: (code: number | null) => void): void {
    this.child.on('exit', (code) => cb(code));
  }

  onError(cb: (err: Error) => void): void {
    this.child.on('error', cb);
  }

  kill(signal?: NodeJS.Signals): Promise<void> {
    return this.terminator.terminate(signal);
  }
}

class ChildTerminalProcess implements AcpTerminalProcess {
  readonly ready: Promise<void>;
  private exitStatus: AcpTerminalExit | undefined;
  private error: Error | undefined;
  private readonly exitListeners: ((status: AcpTerminalExit) => void)[] = [];
  private readonly errorListeners: ((error: Error) => void)[] = [];
  private _exitCode: number | null = null;
  private killSignal: NodeJS.Signals | undefined;
  private readonly terminator: ProcessTreeTerminator;

  constructor(
    private readonly child: ReturnType<typeof spawn>,
    platform: NodeJS.Platform
  ) {
    this.terminator = createChildProcessTreeTerminator(child, {
      platform,
      processGroup: platform !== 'win32',
    });
    // Own errors before yielding, including failures before the caller has a handle.
    this.ready = new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.on('error', (error) => {
        this.error = error;
        reject(error);
        for (const listener of this.errorListeners) listener(error);
      });
    });
    // `close` follows stdio drainage; `exit` can precede the last output chunk.
    child.once('close', (code, signal) => {
      this._exitCode = code;
      // Windows reports a process that taskkill ended as exit code 1, without a signal.
      const killed = platform === 'win32' && code === 1 && this.killSignal;
      this.exitStatus = killed
        ? { exitCode: null, signal: killed }
        : { exitCode: code, signal: signal ?? null };
      for (const listener of this.exitListeners) listener(this.exitStatus);
    });
  }

  get stdout() {
    if (!this.child.stdout) throw new Error('ChildTerminalProcess: child has no stdout');
    return this.child.stdout;
  }

  get stderr() {
    return this.child.stderr ?? undefined;
  }

  get exitCode() {
    return this._exitCode;
  }

  onExit(cb: (status: AcpTerminalExit) => void): void {
    this.exitListeners.push(cb);
    if (this.exitStatus) cb(this.exitStatus);
  }

  onError(cb: (err: Error) => void): void {
    this.errorListeners.push(cb);
    if (this.error) cb(this.error);
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
    // A command that already ended keeps its own exit code.
    if (this.child.exitCode === null) this.killSignal ??= signal;
    return this.terminator.terminate(signal);
  }
}

const fsPort: AcpFs = {
  readFile: (path, encoding) => readFile(path, encoding),
  writeFile: (path, content, encoding) => writeFile(path, content, encoding),
  mkdir: (path, opts) => mkdir(path, opts),
};

export class ChildAcpProcessHost implements AcpRuntimeProcessHost {
  readonly fs = fsPort;

  constructor(
    private readonly options: {
      platform?: NodeJS.Platform;
      fileExists?: FileExists;
    } = {}
  ) {}

  async spawn(spec: {
    command: string;
    args: string[];
    env: Record<string, string>;
    cwd: string;
  }): Promise<AcpProcessHandle> {
    const platform = this.options.platform ?? process.platform;
    const env = platform === 'win32' ? withWindowsSafeExeSearchEnv(spec.env, platform) : spec.env;
    const plan = planExecutableLaunch({
      platform,
      command: spec.command,
      args: spec.args,
      cwd: spec.cwd,
      env,
      fileExists: this.options.fileExists,
    });
    const launch = toChildProcessLaunch(plan.invocation);
    recordSpawn('agent', launch.executable);
    const child = spawn(launch.executable, launch.args, {
      cwd: plan.cwd,
      detached: platform !== 'win32',
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
    const spawnError = captureSpawnError(child);
    if (!child.stdin || !child.stdout) {
      const error = await spawnError.orNextTick();
      throw spawnFailure('ChildAcpProcessHost: failed to spawn process', error);
    }
    spawnError.dispose();
    return new ChildProcessHandle(child, platform);
  }

  async spawnTerminal(spec: {
    command: CommandSpec;
    env: Record<string, string>;
    cwd: string;
  }): Promise<AcpTerminalProcess> {
    const platform = this.options.platform ?? process.platform;
    const env = platform === 'win32' ? withWindowsSafeExeSearchEnv(spec.env, platform) : spec.env;
    const invocation =
      spec.command.kind === 'shell-line'
        ? planShellLaunch({ platform, commandLine: spec.command.commandLine, env })
        : planExecutableLaunch({
            platform,
            command: spec.command.command,
            args: spec.command.args,
            cwd: spec.cwd,
            env,
            fileExists: this.options.fileExists,
          }).invocation;
    const launch = toChildProcessLaunch(invocation);
    recordSpawn('agent', launch.executable);
    const child = spawn(launch.executable, launch.args, {
      cwd: spec.cwd,
      detached: platform !== 'win32',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
    const spawnError = captureSpawnError(child);
    if (!child.stdout) {
      const error = await spawnError.orNextTick();
      throw spawnFailure('ChildAcpProcessHost: failed to spawn terminal', error);
    }
    spawnError.dispose();
    const terminal = new ChildTerminalProcess(child, platform);
    await terminal.ready;
    return terminal;
  }
}

function captureSpawnError(child: ReturnType<typeof spawn>): {
  orNextTick: () => Promise<Error | undefined>;
  dispose: () => void;
} {
  let settled = false;
  let resolveError: (error: Error) => void = () => {};
  const error = new Promise<Error>((resolve) => {
    resolveError = resolve;
  });
  const listener = (value: Error) => {
    settled = true;
    resolveError(value);
  };
  child.once('error', listener);
  return {
    orNextTick: async () => {
      if (settled) return error;
      return Promise.race([
        error,
        new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined))),
      ]);
    },
    dispose: () => child.removeListener('error', listener),
  };
}

function spawnFailure(prefix: string, error: Error | undefined): Error {
  if (!error) return new Error(`${prefix} - no stdio streams`);
  const code = (error as Error & { code?: unknown }).code;
  return new Error(`${prefix} - ${error.message}${typeof code === 'string' ? ` (${code})` : ''}`);
}

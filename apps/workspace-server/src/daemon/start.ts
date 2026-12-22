import {
  spawn as nodeSpawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { err, ok, type Result } from '@emdash/shared';
import { systemClock, waitWithSignal } from '@emdash/shared/scheduling';
import { withFileLock } from './lock';
import { daemonPaths, type DaemonPaths } from './paths';
import { isProcessAlive, readPidFile, removePidFile, type ProcessSignaler } from './pid-file';
import { probeDaemon, type DaemonHealth, type DaemonProbeError } from './probe';
import { isDaemonForSocket, type ReadDaemonCommand } from './process-identity';

export type StartDaemonResult = {
  status: 'already-running' | 'started';
  paths: DaemonPaths;
  health: DaemonHealth;
  pid?: number;
};

export type StartDaemonError = {
  type: 'lock' | 'spawn' | 'timeout' | 'unhealthy' | 'identity';
  message: string;
};

export type SpawnDaemon = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export type StartDaemonOptions = {
  socketPath?: string;
  entrypoint?: string;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  retryMs?: number;
  lockTimeoutMs?: number;
  spawn?: SpawnDaemon;
  probe?: (
    socketPath: string,
    options?: { timeoutMs?: number }
  ) => Promise<Result<DaemonHealth, DaemonProbeError>>;
  signaler?: ProcessSignaler;
  readCommand?: ReadDaemonCommand;
};

export async function startDaemon(
  options: StartDaemonOptions = {}
): Promise<Result<StartDaemonResult, StartDaemonError>> {
  const paths = daemonPaths(options.socketPath);
  const timeoutMs = options.timeoutMs ?? 5_000;
  const retryMs = options.retryMs ?? 50;

  let boot: ReturnType<typeof spawnServe> | undefined;
  try {
    const result = await withFileLock<Result<StartDaemonResult, StartDaemonError>>(
      paths.lockPath,
      async () => {
        const existing = await probe(paths.socketPath, options);
        if (existing.success) {
          return ok({ status: 'already-running' as const, paths, health: existing.data });
        }
        if (existing.error.type === 'unhealthy') {
          return err({
            type: 'unhealthy',
            message: existing.error.message,
          });
        }

        const cleanup = await cleanupDeadDaemonFiles(paths, options);
        if (!cleanup.success) return cleanup;
        try {
          boot = spawnServe(paths, options);
          const deadline = Date.now() + timeoutMs;
          let lastMessage: string;
          do {
            const result = await waitWithSignal(probe(paths.socketPath, options), boot.signal);
            if (result.success)
              return ok({ status: 'started', paths, health: result.data, pid: boot.child.pid });
            lastMessage = result.error.message;
            await systemClock.sleep(retryMs, { signal: boot.signal });
          } while (Date.now() < deadline);
          return err({ type: 'timeout', message: lastMessage });
        } catch (error) {
          return err({
            type: 'spawn' as const,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      },
      { timeoutMs: options.lockTimeoutMs ?? timeoutMs, retryMs }
    );
    if (boot && !result.success) {
      if (result.error.type === 'timeout') {
        // The timer can win before libuv delivers SIGCHLD. Check after releasing the lock,
        // and collect the actual exit status if the OS already sees a dead child.
        await setImmediate();
        if (!boot.signal.aborted && childHasExited(boot.child, options.signaler)) {
          await once(boot.signal, 'abort');
        }
      }
      if (boot.signal.aborted) {
        // A slower, earlier serve may have won the socket while our child was starting.
        const final = await probe(paths.socketPath, options);
        if (final.success) return ok({ status: 'already-running', paths, health: final.data });
        return err({
          type: 'spawn',
          message: `${boot.signal.reason.message}\nServer log: ${oneLine(paths.logPath)}`,
        });
      }
    }
    return result;
  } catch (error) {
    return err({
      type: 'lock',
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    boot?.dispose();
  }
}

function spawnServe(paths: DaemonPaths, options: StartDaemonOptions) {
  const entrypoint = options.entrypoint ?? process.argv[1];
  if (!entrypoint) {
    throw new Error('Cannot start workspace daemon without an entrypoint path');
  }

  const log = openSync(paths.logPath, 'a');
  try {
    const child = (options.spawn ?? nodeSpawn)(
      options.execPath ?? process.execPath,
      [
        entrypoint,
        'serve',
        '--socket',
        isAbsolute(paths.socketPath) ? paths.socketPath : `${process.cwd()}/${paths.socketPath}`,
      ],
      {
        detached: true,
        env: options.env ?? process.env,
        stdio: ['ignore', log, log],
      }
    );
    const stopped = new AbortController();
    const onError = (error: Error) =>
      stopped.abort(new Error(`could not spawn serve: ${oneLine(error.message)}`));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      stopped.abort(
        new Error(
          `serve child ${signal ? `killed by signal ${signal}` : `exited with code ${code}`}`
        )
      );
    child.once('error', onError);
    child.once('exit', onExit);
    return {
      child,
      signal: stopped.signal,
      dispose() {
        child.off('error', onError);
        child.off('exit', onExit);
        child.unref();
      },
    };
  } finally {
    closeSync(log);
  }
}

function childHasExited(child: ChildProcess, signaler?: ProcessSignaler): boolean {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return true;
  if (!isProcessAlive(child.pid, signaler)) return true;
  // kill(pid, 0) also succeeds for an unreaped child. isProcessAlive checks /proc on Linux;
  // on macOS this child is still ours (not launchd's) until libuv collects its exit status.
  if (process.platform !== 'darwin') return false;
  const ps = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(child.pid)], { encoding: 'utf8' });
  return ps.status === 0
    ? ps.stdout.trimStart().startsWith('Z')
    : !isProcessAlive(child.pid, signaler);
}

function oneLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]/g, ' ');
}

async function probe(socketPath: string, options: StartDaemonOptions) {
  return (options.probe ?? probeDaemon)(socketPath, { timeoutMs: options.timeoutMs ?? 1_000 });
}

async function cleanupDeadDaemonFiles(
  paths: DaemonPaths,
  options: StartDaemonOptions
): Promise<Result<void, StartDaemonError>> {
  const pid = await readPidFile(paths.pidPath);
  if (pid.success && isProcessAlive(pid.data, options.signaler)) {
    const identity = await isDaemonForSocket(pid.data, paths.socketPath, options.readCommand);
    if (!identity.success) return identity;
    if (identity.data) {
      return err({
        type: 'unhealthy',
        message: `Workspace daemon pid ${pid.data} is still running; stop it before starting`,
      });
    }
  }
  await removePidFile(paths.pidPath);
  await unlink(paths.socketPath).catch(() => {});
  return ok();
}

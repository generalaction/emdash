import { err, ok, type Result } from '@emdash/shared';
import { daemonPaths, type DaemonPaths } from './paths';
import { isProcessAlive, readPidFile, removePidFile, type ProcessSignaler } from './pid-file';
import { probeDaemon, type DaemonHealth, type DaemonProbeError } from './probe';
import { isDaemonForSocket, type ReadDaemonCommand } from './process-identity';

export type StopDaemonResult = {
  status: 'not-running' | 'stopped';
  paths: DaemonPaths;
  pid?: number;
};

export type StopDaemonError = {
  type: 'signal' | 'timeout' | 'identity' | 'io';
  message: string;
};

export type StopDaemonOptions = {
  socketPath?: string;
  timeoutMs?: number;
  retryMs?: number;
  signaler?: ProcessSignaler;
  readCommand?: ReadDaemonCommand;
  probe?: (
    socketPath: string,
    options?: { timeoutMs?: number }
  ) => Promise<Result<DaemonHealth, DaemonProbeError>>;
  sleep?: (ms: number) => Promise<void>;
};

export async function stopDaemon(
  options: StopDaemonOptions = {}
): Promise<Result<StopDaemonResult, StopDaemonError>> {
  const paths = daemonPaths(options.socketPath);
  const signaler = options.signaler ?? process.kill;
  const pid = await readPidFile(paths.pidPath);

  if (!pid.success) {
    if (pid.error.type === 'missing' || pid.error.type === 'invalid') {
      await removePidFile(paths.pidPath);
      return ok({ status: 'not-running' as const, paths });
    }
    return err({ type: 'io', message: pid.error.message });
  }

  const notRunning = async () => {
    await removePidFile(paths.pidPath);
    return ok({ status: 'not-running' as const, paths, pid: pid.data });
  };
  if (!isProcessAlive(pid.data, signaler)) return notRunning();
  const deadline = Date.now() + (options.timeoutMs ?? 5_000);
  const identity = await isDaemonForSocket(
    pid.data,
    paths.socketPath,
    options.readCommand,
    options.timeoutMs
  );
  if (!identity.success) return identity;
  if (!identity.data) return notRunning();

  try {
    signaler(pid.data, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return notRunning();
    return err({
      type: 'signal',
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const stopped = await waitForStopped(paths.socketPath, pid.data, signaler, options, deadline);
  if (!stopped.success) return stopped;

  await removePidFile(paths.pidPath);
  return ok({ status: 'stopped' as const, paths, pid: pid.data });
}

async function waitForStopped(
  socketPath: string,
  pid: number,
  signaler: ProcessSignaler,
  options: StopDaemonOptions,
  deadline: number
): Promise<Result<void, StopDaemonError>> {
  const retryMs = options.retryMs ?? 50;
  const sleep = options.sleep ?? defaultSleep;

  while (Date.now() <= deadline) {
    const health = await (options.probe ?? probeDaemon)(socketPath, {
      timeoutMs: Math.max(1, Math.min(1_000, deadline - Date.now())),
    });
    if (!isProcessAlive(pid, signaler) && !health.success) {
      return ok();
    }
    await sleep(Math.min(retryMs, Math.max(0, deadline - Date.now())));
  }

  return err({ type: 'timeout', message: `Timed out stopping workspace daemon pid ${pid}` });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

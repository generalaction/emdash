import { fork, type ChildProcess } from 'node:child_process';
import type { Unsubscribe } from '@emdash/shared';
import type { Scope } from '@emdash/shared/concurrency';
import { recordSpawn } from '@emdash/shared/perf';
import { WireError } from '../../api/protocol';
import { listen, type EventEmitterLike } from '../events';
import type { ProcessExit, WorkerProcess, WorkerProcessSpawner, WorkerProcessSpec } from '../types';

export function childProcessSpawner(): WorkerProcessSpawner {
  return {
    spawn(spec: WorkerProcessSpec, _scope: Scope): Promise<WorkerProcess> {
      return spawnChildProcess(spec);
    },
  };
}

/**
 * Resolves once the process exists. A fork that fails to spawn (missing cwd, EACCES,
 * EMFILE, ...) emits 'error' and never 'exit': it rejects here with that error, so the
 * worker slot retries it instead of waiting out its ready timeout.
 */
async function spawnChildProcess(spec: WorkerProcessSpec): Promise<WorkerProcess> {
  recordSpawn('worker', spec.entry);
  const child = fork(spec.entry, [...(spec.args ?? [])], {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    // Structured-clone (V8) serialization preserves `undefined` values, typed
    // arrays, and Dates across the IPC channel, matching Wire payload semantics.
    serialization: 'advanced',
  });

  await new Promise<void>((resolve, reject) => {
    const onSpawn = (): void => {
      child.off('error', onError);
      resolve();
    };
    const onError = (error: Error): void => {
      child.off('spawn', onSpawn);
      reject(error);
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });

  const alive = (): boolean => child.exitCode === null && child.signalCode === null;
  // A worker whose IPC channel closed while the process lives on can never answer again:
  // kill it, so its exit fails in-flight calls and supervision restarts it.
  const killIfAlive = (): void => {
    if (alive()) child.kill('SIGKILL');
  };
  child.on('disconnect', killIfAlive);
  // A dying worker closes its IPC channel before its 'exit' is processed. Without a
  // listener, a send in that window emits an unhandled 'error' (ERR_IPC_CHANNEL_CLOSED)
  // that crashes the host. The exit path and supervision handle the dead worker.
  child.on('error', killIfAlive);

  return {
    get pid() {
      return child.pid;
    },
    send(message) {
      if (!child.connected) {
        killIfAlive();
        // Thrown synchronously, the connection holds or fails the call cleanly.
        throw new WireError('DISCONNECTED', 'Wire worker channel closed');
      }
      child.send(message as Parameters<ChildProcess['send']>[0], (error) => {
        // The channel closed after the check. The message is lost; the exit path fails
        // in-flight calls once the worker is gone.
        if (error) killIfAlive();
      });
    },
    onMessage(cb): Unsubscribe {
      return listen(child as unknown as EventEmitterLike, 'message', (message) => cb(message));
    },
    onExit(cb): Unsubscribe {
      return listen(child as unknown as EventEmitterLike, 'exit', (code, signal) =>
        cb(toProcessExit(code, signal))
      );
    },
    onStdio(cb): Unsubscribe {
      return listenToStdio(child, cb);
    },
    kill(): void {
      child.kill('SIGKILL');
    },
  };
}

function listenToStdio(
  child: ChildProcess,
  cb: (stream: 'stdout' | 'stderr', chunk: string) => void
): Unsubscribe {
  const unsubscribeStdout = listen(
    child.stdout as unknown as EventEmitterLike | undefined,
    'data',
    (chunk) => cb('stdout', stringifyChunk(chunk))
  );
  const unsubscribeStderr = listen(
    child.stderr as unknown as EventEmitterLike | undefined,
    'data',
    (chunk) => cb('stderr', stringifyChunk(chunk))
  );
  return () => {
    unsubscribeStdout();
    unsubscribeStderr();
  };
}

function toProcessExit(code: unknown, signal: unknown): ProcessExit {
  return {
    code: typeof code === 'number' ? code : null,
    signal: typeof signal === 'string' ? signal : null,
  };
}

function stringifyChunk(chunk: unknown): string {
  if (typeof chunk === 'string') return chunk;
  if (Buffer.isBuffer(chunk)) return chunk.toString('utf8');
  return String(chunk);
}

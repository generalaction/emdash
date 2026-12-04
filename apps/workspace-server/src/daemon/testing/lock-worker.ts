import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { appendFile, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { acquireFileLock } from '../lock';
import { isProcessAlive } from '../pid-file';

// A start for the lock tests, run as its own process. `new` uses the lock; `old` does what an
// older server's `start` did: create the lock file exclusively, retry, unlink it unconditionally.
export type WorkerRequest = { dir: string; mode: 'new' | 'old'; holdMs: number; timeoutMs: number };
export type WorkerReply = { pid: number; mode: 'new' | 'old'; error: string | null };

process.on('message', (request: WorkerRequest) => {
  void hold(request).then(
    (error) =>
      process.send?.({ pid: process.pid, mode: request.mode, error } satisfies WorkerReply),
    (error: unknown) =>
      process.send?.({
        pid: process.pid,
        mode: request.mode,
        error: String(error),
      } satisfies WorkerReply)
  );
});

async function hold({ dir, mode, holdMs, timeoutMs }: WorkerRequest): Promise<string | null> {
  const lockPath = join(dir, 'workspace.sock.lock');
  const release =
    mode === 'new' ? await acquireNew(lockPath, timeoutMs) : await acquireOld(lockPath, timeoutMs);
  process.send?.({ event: 'holding' });
  // Markers: `inside-new` must never have two live new holders; `inside-any` counts old/new overlaps.
  const overlapNew = mode === 'new' ? await enter(join(dir, 'inside-new')) : null;
  const overlapAny = await enter(join(dir, 'inside-any'));
  await appendFile(
    join(dir, 'holders.log'),
    `${process.pid} ${mode}${overlapAny ? ` overlap-with-${overlapAny}` : ''}\n`
  );
  await new Promise((resolve) => setTimeout(resolve, holdMs));
  if (mode === 'new') await unlink(join(dir, 'inside-new')).catch(() => {});
  await unlink(join(dir, 'inside-any')).catch(() => {});
  await release();
  return overlapNew ? `two new holders: ${process.pid} and ${overlapNew}` : null;
}

/**
 * Creates a marker with this pid; returns the holder found inside instead, if any. A killed
 * holder's marker stays behind, and the kernel releases its locks while the process still shows
 * as running, so an apparently live owner is watched: if it dies, the marker was stale; if it
 * removes the marker itself, it was holding at the same time.
 */
async function enter(marker: string): Promise<string | null> {
  for (;;) {
    try {
      const handle = await open(marker, 'wx');
      await handle.writeFile(String(process.pid));
      await handle.close();
      return null;
    } catch {
      const other = Number(await readFile(marker, 'utf8').catch(() => '0'));
      for (let i = 0; i < 400 && other > 0 && isLive(other); i += 1) {
        const owner = await readFile(marker, 'utf8').catch(() => null);
        if (owner !== String(other)) return String(other);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (other > 0 && isLive(other)) return String(other);
      await unlink(marker).catch(() => {}); // left by a killed holder
    }
  }
}

async function acquireNew(lockPath: string, timeoutMs: number) {
  const lock = await acquireFileLock(lockPath, { timeoutMs, retryMs: 2 });
  return () => lock.release();
}

async function acquireOld(lockPath: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx');
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      return () => unlink(lockPath).catch(() => {});
    } catch {
      if (Date.now() >= deadline) throw new Error('old start timed out');
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }
}

/** Alive and not a zombie: a SIGKILLed holder stays a zombie until the test process reaps it. */
function isLive(pid: number): boolean {
  if (!isProcessAlive(pid)) return false;
  try {
    const state =
      process.platform === 'linux'
        ? readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()!.charAt(0)
        : execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return !state.startsWith('Z');
  } catch {
    return false;
  }
}

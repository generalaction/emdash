import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { isProcessAlive } from './pid-file';

/**
 * A lock whose owner can't be identified (written by an older server, by another machine
 * sharing this home directory, or caught mid-write) counts as abandoned once its file is
 * this old. A start holds the lock for its probe, spawn and health wait: a few seconds.
 */
export const UNIDENTIFIED_LOCK_MAX_AGE_MS = 2 * 60_000;

export type FileLockOptions = {
  timeoutMs?: number;
  retryMs?: number;
  /** Identifies a live process across pid reuse; null when it can't be read. */
  processStartIdentity?: (pid: number) => Promise<string | null>;
};

export type FileLock = {
  release(): Promise<void>;
};

export async function acquireFileLock(
  lockPath: string,
  options: FileLockOptions = {}
): Promise<FileLock> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const retryMs = options.retryMs ?? 50;
  const startIdentity = options.processStartIdentity ?? readProcessStartIdentity;
  const deadline = performance.now() + timeoutMs;
  const identity = (await startIdentity(process.pid)) ?? '';
  // The nonce tells this lock apart from any other, even one left by the same pid.
  const content = `${process.pid}\n${hostname()}\n${identity}\n${randomUUID()}\n`;

  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  while (true) {
    try {
      const handle = await open(lockPath, 'wx');
      await handle.writeFile(content);
      await handle.close();
      return {
        async release() {
          const current = await readFile(lockPath, 'utf8').catch(() => null);
          if (current === content) await unlink(lockPath).catch(() => {});
        },
      };
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
    }
    const held = await readLock(lockPath);
    if (held && (await isAbandoned(held, startIdentity))) {
      await removeAbandonedLock(lockPath, held.content);
      continue;
    }
    if (performance.now() >= deadline) {
      throw new Error(`Timed out acquiring workspace daemon lock: ${lockPath}`);
    }
    await sleep(retryMs);
  }
}

async function readLock(lockPath: string): Promise<{ content: string; mtimeMs: number } | null> {
  try {
    const [content, info] = await Promise.all([readFile(lockPath, 'utf8'), stat(lockPath)]);
    return { content, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
}

async function isAbandoned(
  held: { content: string; mtimeMs: number },
  startIdentity: (pid: number) => Promise<string | null>
): Promise<boolean> {
  const [pidLine = '', host = '', recorded = ''] = held.content.split('\n');
  if (/^\d+$/.test(pidLine) && host === hostname() && recorded) {
    const pid = Number(pidLine);
    if (!isProcessAlive(pid)) return true;
    const current = await startIdentity(pid);
    if (current !== null) return current !== recorded;
  }
  return Date.now() - held.mtimeMs > UNIDENTIFIED_LOCK_MAX_AGE_MS;
}

/**
 * Moves the lock aside rather than unlinking it, so of two starts breaking the same
 * abandoned lock, the one that moved the other's fresh lock instead puts it back.
 */
async function removeAbandonedLock(lockPath: string, abandoned: string): Promise<void> {
  const aside = `${lockPath}.abandoned-${randomUUID()}`;
  try {
    await rename(lockPath, aside);
  } catch {
    return;
  }
  if ((await readFile(aside, 'utf8').catch(() => null)) !== abandoned) {
    await link(aside, lockPath).catch(() => {});
  }
  await unlink(aside).catch(() => {});
}

/** Linux: boot id and start time in clock ticks. macOS: `ps` start time, in UTC. */
export async function readProcessStartIdentity(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'linux') {
      const [bootId, procStat] = await Promise.all([
        readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
        readFile(`/proc/${pid}/stat`, 'utf8'),
      ]);
      // Field 22 (starttime), counted after the parenthesized command name.
      const startTicks = procStat.slice(procStat.lastIndexOf(')') + 2).split(' ')[19];
      return startTicks ? `${bootId.trim()}:${startTicks}` : null;
    }
    const { stdout } = await promisify(execFile)('ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {}
): Promise<T> {
  const lock = await acquireFileLock(lockPath, options);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}

function isAlreadyExistsError(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'EEXIST'
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

import { link, mkdir, open, readFile, stat, truncate, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { errorText, writeStderrLine } from '../stderr';
import { isProcessAlive } from './pid-file';

export type FileLockOptions = {
  timeoutMs?: number;
  retryMs?: number;
  /** Opens the kernel lock database; replaceable to simulate a file system without locks. */
  openKernelLock?: (path: string) => Promise<KernelLockDatabase>;
};

export type FileLock = {
  release(): Promise<void>;
};

export type KernelLockDatabase = { exec(sql: string): unknown; close(): unknown };

/** Marks a lock file written by a start that held the kernel lock. */
const KERNEL_LOCKED = 'kernel-locked';
/** An older server's lock file this old is treated as left by a dead start. */
export const OLD_LOCK_MAX_AGE_MS = 2 * 60_000;

/**
 * Starts are serialized by an exclusive SQLite lock on `<lock>.db`, which the kernel releases
 * when the process dies, so a killed start leaves nothing that blocks the next one. Under it the
 * lock file is still taken as before, so an older server's `start` stays excluded. Where the
 * SQLite lock can't work at all, starts use the lock file alone, as before.
 */
export async function acquireFileLock(
  lockPath: string,
  options: FileLockOptions = {}
): Promise<FileLock> {
  const retryMs = options.retryMs ?? 50;
  const deadline = Date.now() + (options.timeoutMs ?? 5_000);
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const kernel = await acquireKernelLock(lockPath, deadline, retryMs, options);
  try {
    await takeLockFile(lockPath, deadline, retryMs, kernel !== null);
  } catch (error) {
    kernel?.close();
    throw error;
  }
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      // While the kernel lock is held, no other start can have replaced this lock file.
      await unlink(lockPath).catch(() => {});
      kernel?.close();
    },
  };
}

async function acquireKernelLock(
  lockPath: string,
  deadline: number,
  retryMs: number,
  options: FileLockOptions
): Promise<KernelLockDatabase | null> {
  const path = `${lockPath}.db`;
  const openDatabase = options.openKernelLock ?? openSqlite;
  let db: KernelLockDatabase | undefined;
  let repaired = false;
  try {
    // Default locking mode on purpose: in EXCLUSIVE mode a waiter keeps the shared lock it took
    // while trying, so two waiters block each other for ever once the holder is gone.
    db = await openDatabase(path);
    for (;;) {
      try {
        // The write proves the lock: on a read-only database file SQLite opens the file read-only
        // and BEGIN EXCLUSIVE succeeds without locking anything; the write then fails instead.
        db.exec('BEGIN EXCLUSIVE; PRAGMA user_version = 0');
        return db;
      } catch (error) {
        const code = (error as { code?: string }).code ?? '';
        if (code.startsWith('SQLITE_BUSY')) {
          if (Date.now() >= deadline) throw new LockTimeout(lockPath);
          await sleep(retryMs);
        } else if (!repaired && (code === 'SQLITE_NOTADB' || code.startsWith('SQLITE_CORRUPT'))) {
          // Bad content, not a file-system problem: empty the file once. In place, so every start
          // keeps locking the same inode, and the lock itself holds nothing worth keeping.
          repaired = true;
          db.close();
          db = undefined;
          await truncate(path, 0);
          db = await openDatabase(path);
        } else {
          throw error;
        }
      }
    }
  } catch (error) {
    db?.close();
    if (error instanceof LockTimeout) throw error;
    writeStderrLine(`Start lock without kernel locking (${errorText(error)}): ${lockPath}`);
    return null;
  }
}

async function openSqlite(path: string): Promise<KernelLockDatabase> {
  return new Database(path, { timeout: 0 });
}

async function takeLockFile(
  lockPath: string,
  deadline: number,
  retryMs: number,
  kernelLocked: boolean
): Promise<void> {
  // Under the kernel lock the record is written first and linked in, so a start killed midway
  // never leaves an empty lock file; `<lock>.new` is only used by the kernel-lock holder.
  const staged = `${lockPath}.new`;
  if (kernelLocked) {
    await unlink(staged).catch(() => {});
    await writeFile(staged, `${process.pid}\n${KERNEL_LOCKED}\n`);
  }
  for (;;) {
    try {
      if (kernelLocked) {
        await link(staged, lockPath);
        await unlink(staged);
      } else {
        const handle = await open(lockPath, 'wx');
        await handle.writeFile(`${process.pid}\n`);
        await handle.close();
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (kernelLocked && (await isLeftBehind(lockPath))) {
      await unlink(lockPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      continue;
    }
    if (Date.now() >= deadline) throw new LockTimeout(lockPath);
    await sleep(retryMs);
  }
}

/**
 * Only called while holding the kernel lock. A kernel-locked start's lock file was left by a
 * dead process: a live one would still hold the kernel lock. An older server's lock file is
 * left behind once its pid is dead or the file is older than the bound.
 */
async function isLeftBehind(lockPath: string): Promise<boolean> {
  try {
    const [content, info] = await Promise.all([readFile(lockPath, 'utf8'), stat(lockPath)]);
    const [pidLine = '', marker] = content.split('\n');
    if (marker === KERNEL_LOCKED) return true;
    const pid = /^\d+$/.test(pidLine) ? Number(pidLine) : 0;
    return (pid > 0 && !isProcessAlive(pid)) || Date.now() - info.mtimeMs > OLD_LOCK_MAX_AGE_MS;
  } catch {
    return false;
  }
}

class LockTimeout extends Error {
  constructor(lockPath: string) {
    super(`Timed out acquiring workspace daemon lock: ${lockPath}`);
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readlinkSync } from 'node:fs';
import { link, mkdir, open, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  formatLockRecord,
  initialStarter,
  isAbandoned,
  recordedOwnerPid,
  stepLock,
  UNIDENTIFIED_LOCK_MAX_AGE_MS,
  type FileSnapshot,
  type LockOp,
  type LockResult,
} from './lock-protocol';

export type FileLockOptions = {
  timeoutMs?: number;
  retryMs?: number;
  /** Identifies a live process across pid reuse; null when it can't be read. */
  processStartIdentity?: (pid: number) => Promise<string | null>;
};

export type FileLock = {
  release(): Promise<void>;
};

/** This machine, and on Linux this pid namespace: where a recorded pid can be checked. */
export const LOCK_HOST = `${hostname()}${linuxPidNamespace()}`;

export async function acquireFileLock(
  lockPath: string,
  options: FileLockOptions = {}
): Promise<FileLock> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const retryMs = options.retryMs ?? 50;
  const startIdentity = options.processStartIdentity ?? readProcessStartIdentity;
  const deadline = performance.now() + timeoutMs;
  const id = randomUUID();
  const identity = (await startIdentity(process.pid)) ?? '';
  const record = formatLockRecord({ pid: process.pid, host: LOCK_HOST, identity, id });
  const names = { lock: lockPath, temporary: `${lockPath}.${id}.tmp`, record };

  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  let starter = initialStarter;
  let result: LockResult = null;
  for (;;) {
    const next = stepLock(starter, result, names);
    starter = next.starter;
    const { op } = next;
    if (op.type === 'acquired') {
      await removeDeadLeftovers(lockPath);
      return { release: () => releaseFileLock(lockPath, record) };
    }
    if (op.type === 'failed') {
      throw new Error(`Timed out acquiring workspace daemon lock: ${lockPath}`);
    }
    if (op.type === 'retry') {
      if (performance.now() >= deadline) result = 'timeout';
      else {
        if (op.sleep) await sleep(retryMs);
        result = 'continue';
      }
      continue;
    }
    result = await runLockOp(op, startIdentity);
  }
}

/**
 * Starts killed mid-acquire leave `.tmp` and `.reclaim-*` files. The holder removes those whose
 * recorded pid is dead (or, without a record, that are past the age bound). It skips the start
 * identity, which on macOS costs a `ps` per file; a file whose pid was reused stays until that
 * process exits. Gates only matter for the lock file they were taken for, which the holder has
 * replaced, so this can't free a live takeover.
 */
async function removeDeadLeftovers(lockPath: string): Promise<void> {
  const directory = dirname(lockPath);
  for (const name of await readdir(directory).catch(() => [])) {
    if (!name.startsWith(`${basename(lockPath)}.`) || !/\.(tmp|reclaim-\d+-\d+)$/.test(name))
      continue;
    const file = await snapshotFile(join(directory, name)).catch(() => null);
    if (!file) continue;
    const pid = recordedOwnerPid(file.content, LOCK_HOST);
    const unidentifiedAge = Date.now() - file.mtimeMs;
    const gone = pid === null ? unidentifiedAge > UNIDENTIFIED_LOCK_MAX_AGE_MS : !isOwnerAlive(pid);
    if (gone) await unlink(join(directory, name)).catch(() => {});
  }
}

/** Removes the lock only while it still holds this owner's record. */
async function releaseFileLock(lockPath: string, record: string): Promise<void> {
  if ((await snapshotFile(lockPath))?.content === record) await unlink(lockPath).catch(() => {});
}

async function runLockOp(
  op: LockOp,
  startIdentity: (pid: number) => Promise<string | null>
): Promise<LockResult> {
  switch (op.type) {
    case 'snapshot':
      return snapshotFile(op.path);
    case 'judge': {
      const pid = recordedOwnerPid(op.content, LOCK_HOST);
      const alive = pid !== null && isOwnerAlive(pid);
      const owner =
        pid === null ? null : { alive, identity: alive ? await startIdentity(pid) : null };
      const context = { host: LOCK_HOST, now: Date.now() };
      return isAbandoned(op.content, op.mtimeMs, context, owner) ? 'abandoned' : 'held';
    }
    case 'create':
    case 'link':
    case 'rename':
    case 'unlink':
      try {
        if (op.type === 'create') await writeFile(op.path, op.content ?? '', { flag: 'wx' });
        else if (op.type === 'link') await link(op.path, op.to ?? '');
        else if (op.type === 'rename') await rename(op.path, op.to ?? '');
        else await unlink(op.path);
        return 'ok';
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') return 'exists';
        if (code === 'ENOENT') return 'missing';
        throw error;
      }
    default:
      throw new TypeError(`Unexpected lock op ${op.type}`);
  }
}

/** Inode, content and mtime of one file, read through one descriptor. */
async function snapshotFile(path: string): Promise<FileSnapshot | null> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    return { ino: info.ino, content: await handle.readFile('utf8'), mtimeMs: info.mtimeMs };
  } finally {
    await handle.close();
  }
}

/** EPERM means the pid exists but belongs to another user; the start identity decides. */
function isOwnerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function linuxPidNamespace(): string {
  try {
    return process.platform === 'linux' ? `:${readlinkSync('/proc/self/ns/pid')}` : '';
  } catch {
    return '';
  }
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
      timeout: 5_000,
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { acquireFileLock, OLD_LOCK_MAX_AGE_MS, type KernelLockDatabase } from './lock';

// timeoutMs: 0 makes an acquisition a single attempt, so no test waits on the clock.
const once = { timeoutMs: 0, retryMs: 1 };

async function tempLockPath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'emdash-start-lock-')), 'workspace.sock.lock');
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid!;
}

async function age(path: string, ms: number): Promise<void> {
  const time = new Date(Date.now() - ms);
  await utimes(path, time, time);
}

describe('acquireFileLock', () => {
  it('excludes a second start in the same process until the first releases', async () => {
    const lockPath = await tempLockPath();
    const first = await acquireFileLock(lockPath, once);
    await expect(acquireFileLock(lockPath, once)).rejects.toThrow(/Timed out/);
    await first.release();
    const second = await acquireFileLock(lockPath, once);
    expect(await readFile(lockPath, 'utf8')).toBe(`${process.pid}\nkernel-locked\n`);
    await second.release();
    expect(await readdir(join(lockPath, '..'))).toEqual(['workspace.sock.lock.db']);
  });

  it('removes a lock file left by a start that held the kernel lock', async () => {
    const lockPath = await tempLockPath();
    await writeFile(lockPath, `${process.pid}\nkernel-locked\n`);
    const lock = await acquireFileLock(lockPath, once);
    await lock.release();
  });

  it("does not remove a later start's lock file when released twice", async () => {
    const lockPath = await tempLockPath();
    const first = await acquireFileLock(lockPath, once);
    await first.release();
    const second = await acquireFileLock(lockPath, once);
    await first.release();
    expect(await readFile(lockPath, 'utf8')).toBe(`${process.pid}\nkernel-locked\n`);
    await second.release();
  });

  it('replaces a read-only staging file left behind', async () => {
    const lockPath = await tempLockPath();
    await writeFile(`${lockPath}.new`, 'stale');
    await chmod(`${lockPath}.new`, 0o444);
    const lock = await acquireFileLock(lockPath, once);
    expect(await readFile(lockPath, 'utf8')).toBe(`${process.pid}\nkernel-locked\n`);
    await lock.release();
  });

  it("repairs a corrupt lock database once and takes a dead start's lock file", async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const lockPath = await tempLockPath();
      await writeFile(`${lockPath}.db`, 'this is not a database, just garbage bytes '.repeat(200));
      await writeFile(lockPath, `${await deadPid()}\nkernel-locked\n`);
      const lock = await acquireFileLock(lockPath, once);
      expect(await readFile(lockPath, 'utf8')).toBe(`${process.pid}\nkernel-locked\n`);
      await lock.release();
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it('removes its lock file before it releases the kernel lock', async () => {
    const lockPath = await tempLockPath();
    const lockFileAtClose: boolean[] = [];
    const openKernelLock = async (path: string): Promise<KernelLockDatabase> => {
      const db = new Database(path, { timeout: 0 });
      return {
        exec: (sql: string) => db.exec(sql),
        close: () => {
          lockFileAtClose.push(existsSync(lockPath));
          db.close();
        },
      };
    };
    const lock = await acquireFileLock(lockPath, { ...once, openKernelLock });
    await lock.release();
    // Otherwise a start could take the kernel lock, remove this lock file as left behind and
    // take it, and then lose it to this release.
    expect(lockFileAtClose).toEqual([false]);
  });

  describe("an older server's lock file", () => {
    it('is waited for while its pid is alive and it is recent', async () => {
      const lockPath = await tempLockPath();
      await writeFile(lockPath, `${process.pid}\n`);
      await expect(acquireFileLock(lockPath, once)).rejects.toThrow(/Timed out/);
    });

    it('is waited for while empty (being written) and recent', async () => {
      const lockPath = await tempLockPath();
      await writeFile(lockPath, '');
      await expect(acquireFileLock(lockPath, once)).rejects.toThrow(/Timed out/);
    });

    it('is removed when its pid is dead', async () => {
      const lockPath = await tempLockPath();
      await writeFile(lockPath, `${await deadPid()}\n`);
      const lock = await acquireFileLock(lockPath, once);
      await lock.release();
    });

    it.each([
      ['a live pid', () => `${process.pid}\n`],
      ['no pid', () => ''],
    ])('is removed when older than the bound, with %s', async (_label, content) => {
      const lockPath = await tempLockPath();
      await writeFile(lockPath, content());
      await age(lockPath, OLD_LOCK_MAX_AGE_MS + 1_000);
      const lock = await acquireFileLock(lockPath, once);
      await lock.release();
    });
  });

  describe('where the kernel lock does not work', () => {
    const failing = (step: 'open' | 'lock') => ({
      ...once,
      openKernelLock: async (): Promise<KernelLockDatabase> => {
        if (step === 'open') throw new Error('unable to open database file');
        return {
          exec: (sql: string) => {
            if (sql.startsWith('BEGIN')) {
              throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_LOCK' });
            }
          },
          close: () => undefined,
        };
      },
    });

    const notRoot = process.getuid?.() !== 0;

    it.runIf(notRoot).each([
      ['an empty', async (_lockPath: string) => undefined],
      ['a one-page', async (lockPath: string) => (await acquireFileLock(lockPath, once)).release()],
    ])(
      'falls back when %s lock database is read-only, where SQLite would not lock it',
      async (_label, prepare) => {
        const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
          const lockPath = await tempLockPath();
          await writeFile(`${lockPath}.db`, '');
          await prepare(lockPath);
          await chmod(`${lockPath}.db`, 0o444);
          const lock = await acquireFileLock(lockPath, once);
          expect(await readFile(lockPath, 'utf8')).toBe(`${process.pid}\n`);
          await expect(acquireFileLock(lockPath, once)).rejects.toThrow(/Timed out/);
          await lock.release();
          expect(String(write.mock.calls[0]?.[0])).toMatch(/^Start lock without kernel locking/);
        } finally {
          write.mockRestore();
        }
      }
    );

    it.runIf(notRoot)(
      'fails as before in a read-only directory instead of running unlocked',
      async () => {
        const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const lockPath = await tempLockPath();
        await (await acquireFileLock(lockPath, once)).release();
        await chmod(dirname(lockPath), 0o500);
        try {
          await expect(acquireFileLock(lockPath, once)).rejects.toMatchObject({ code: 'EACCES' });
          expect(String(write.mock.calls[0]?.[0])).toMatch(/^Start lock without kernel locking/);
        } finally {
          await chmod(dirname(lockPath), 0o700);
          write.mockRestore();
        }
      }
    );

    it.each(['open', 'lock'] as const)(
      'falls back to the lock file alone when %s fails, as before',
      async (step) => {
        const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
          const lockPath = await tempLockPath();
          const lock = await acquireFileLock(lockPath, failing(step));
          expect(await readFile(lockPath, 'utf8')).toBe(`${process.pid}\n`);
          // As before: a held lock file is waited for, even one whose owner is gone.
          await expect(acquireFileLock(lockPath, failing(step))).rejects.toThrow(/Timed out/);
          await lock.release();
          await writeFile(lockPath, `${await deadPid()}\nkernel-locked\n`);
          await expect(acquireFileLock(lockPath, failing(step))).rejects.toThrow(/Timed out/);
          expect(write.mock.calls.map(([line]) => String(line))).toEqual(
            Array(3).fill(expect.stringMatching(/^Start lock without kernel locking/))
          );
        } finally {
          write.mockRestore();
        }
      }
    );
  });
});

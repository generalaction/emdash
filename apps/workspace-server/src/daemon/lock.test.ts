import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acquireFileLock, LOCK_HOST, readProcessStartIdentity, type FileLock } from './lock';
import { parseLockRecord, UNIDENTIFIED_LOCK_MAX_AGE_MS } from './lock-protocol';

// timeoutMs: 0 makes every acquisition a single attempt: a lock is either taken over at
// once or the acquisition fails, so no test waits on the clock.
const once = { timeoutMs: 0, retryMs: 1 };

async function tempLockPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'emdash-workspace-daemon-lock-'));
  return join(dir, 'workspace.sock.lock');
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid!;
}

function lockContent(pid: number, identity: string, host = LOCK_HOST): string {
  return `${pid}\n${host}\n${identity}\nnonce\n`;
}

async function backdate(lockPath: string, ageMs: number): Promise<void> {
  const time = new Date(Date.now() - ageMs);
  await utimes(lockPath, time, time);
}

describe('acquireFileLock', () => {
  it('reads a start identity for a live process and none for a dead one', async () => {
    expect(await readProcessStartIdentity(process.pid)).toEqual(expect.any(String));
    expect(await readProcessStartIdentity(await deadPid())).toBeNull();
  });

  it('takes over a lock whose owner died (#3601)', async () => {
    const lockPath = await tempLockPath();
    await writeFile(lockPath, lockContent(await deadPid(), 'boot:1'));

    const lock = await acquireFileLock(lockPath, once);
    expect((await readFile(lockPath, 'utf8')).split('\n')[0]).toBe(String(process.pid));
    await lock.release();
  });

  it('waits for a lock whose owner is alive, however old the file is', async () => {
    const lockPath = await tempLockPath();
    const identity = (await readProcessStartIdentity(process.pid))!;
    await writeFile(lockPath, lockContent(process.pid, identity));
    await backdate(lockPath, 10 * UNIDENTIFIED_LOCK_MAX_AGE_MS);

    await expect(acquireFileLock(lockPath, once)).rejects.toThrow(/Timed out/);
  });

  it('takes over a lock whose pid now belongs to another process', async () => {
    const lockPath = await tempLockPath();
    await writeFile(lockPath, lockContent(process.pid, 'an earlier process'));

    const lock = await acquireFileLock(lockPath, once);
    await lock.release();
  });

  it('waits for a live owner whose start identity cannot be read until the age bound', async () => {
    const lockPath = await tempLockPath();
    await writeFile(lockPath, lockContent(process.pid, 'recorded'));
    const unreadable = { ...once, processStartIdentity: async () => null };

    await expect(acquireFileLock(lockPath, unreadable)).rejects.toThrow(/Timed out/);
    await backdate(lockPath, UNIDENTIFIED_LOCK_MAX_AGE_MS + 1_000);
    const lock = await acquireFileLock(lockPath, unreadable);
    await lock.release();
  });

  it('never shows the lock without its owner record, and leaves no files behind', async () => {
    const lockPath = await tempLockPath();
    await writeFile(lockPath, lockContent(await deadPid(), 'boot:1'));

    const lock = await acquireFileLock(lockPath, once);
    expect(await readdir(dirname(lockPath))).toEqual(['workspace.sock.lock']);
    expect(parseLockRecord(await readFile(lockPath, 'utf8'))?.pid).toBe(process.pid);
    await lock.release();
    expect(await readdir(dirname(lockPath))).toEqual([]);
  });

  it('removes the temporary and gate files of dead starts once it holds the lock', async () => {
    const lockPath = await tempLockPath();
    const dead = lockContent(await deadPid(), 'boot:1');
    const live = lockContent(process.pid, (await readProcessStartIdentity(process.pid))!);
    await writeFile(`${lockPath}.dead-start.tmp`, dead);
    await writeFile(`${lockPath}.reclaim-12-0`, dead);
    await writeFile(`${lockPath}.live-start.tmp`, live);
    await writeFile(`${lockPath}.reclaim-12-1`, live);
    await writeFile(`${lockPath}.old-and-unidentified.tmp`, '');
    await backdate(`${lockPath}.old-and-unidentified.tmp`, UNIDENTIFIED_LOCK_MAX_AGE_MS + 1_000);
    await writeFile(`${lockPath}.recent-and-unidentified.tmp`, '');

    const lock = await acquireFileLock(lockPath, once);
    expect((await readdir(dirname(lockPath))).sort()).toEqual([
      'workspace.sock.lock',
      'workspace.sock.lock.live-start.tmp',
      'workspace.sock.lock.recent-and-unidentified.tmp',
      'workspace.sock.lock.reclaim-12-1',
    ]);
    await lock.release();
  });

  it('lets exactly one of two starts take over the same abandoned lock', async () => {
    for (let round = 0; round < 20; round += 1) {
      const lockPath = await tempLockPath();
      await writeFile(lockPath, lockContent(await deadPid(), 'boot:1'));

      const results = await Promise.allSettled([
        acquireFileLock(lockPath, once),
        acquireFileLock(lockPath, once),
      ]);
      const held = results.filter(
        (result): result is PromiseFulfilledResult<FileLock> => result.status === 'fulfilled'
      );
      expect(held).toHaveLength(1);
      expect(await readFile(lockPath, 'utf8')).toMatch(new RegExp(`^${process.pid}\\n`));
      await held[0]!.value.release();
    }
  });

  describe('a lock without an owner identity (older server, other machine, mid-write)', () => {
    it.each([
      ['an older server', `${process.pid}\n`],
      ['another machine', lockContent(process.pid, 'boot:1', `not-${LOCK_HOST}`)],
      ['an empty file', ''],
    ])('from %s is kept while recent and taken over once old', async (_label, content) => {
      const lockPath = await tempLockPath();
      await writeFile(lockPath, content);
      await backdate(lockPath, UNIDENTIFIED_LOCK_MAX_AGE_MS - 60_000);
      await expect(acquireFileLock(lockPath, once)).rejects.toThrow(/Timed out/);

      await backdate(lockPath, UNIDENTIFIED_LOCK_MAX_AGE_MS + 1_000);
      const lock = await acquireFileLock(lockPath, once);
      await lock.release();
    });

    it('is kept when its time is in the future (clock moved back)', async () => {
      const lockPath = await tempLockPath();
      await writeFile(lockPath, `${process.pid}\n`);
      await backdate(lockPath, -60 * 60_000);

      await expect(acquireFileLock(lockPath, once)).rejects.toThrow(/Timed out/);
    });
  });

  it('does not remove a lock it no longer holds on release', async () => {
    const lockPath = await tempLockPath();
    const lock = await acquireFileLock(lockPath, once);
    await writeFile(lockPath, lockContent(process.pid, 'someone else'));

    await lock.release();
    expect(await readFile(lockPath, 'utf8')).toBe(lockContent(process.pid, 'someone else'));
  });
});

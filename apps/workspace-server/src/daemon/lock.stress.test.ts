import { fork, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LOCK_HOST } from './lock';
import { formatLockRecord, UNIDENTIFIED_LOCK_MAX_AGE_MS } from './lock-protocol';
import type { StressReply, StressRequest } from './testing/lock-stress-worker';

// Real processes on the real file system: STARTERS processes take the same lock at once,
// ROUNDS times. Every holder checks it is alone (an exclusive marker file and the last line
// of a shared log). Rounds start from no lock, a lock of a dead process, an older server's
// lock and an empty file past the age bound; every fifth round one holder dies holding it.
// Default: 16 starters, 5 rounds (every seed once, one death). LOCK_MODEL_FULL=1: 50 x 200.
const FULL = Boolean(process.env.LOCK_MODEL_FULL);
const STARTERS = FULL ? 50 : 16;
const ROUNDS = Number(process.env.LOCK_STRESS_ROUNDS ?? (FULL ? 200 : 5));
const worker = join(import.meta.dirname, 'testing', 'lock-stress-worker.ts');

const workers: ChildProcess[] = [];
afterAll(() => {
  for (const child of workers) child.kill('SIGKILL');
});

function startWorker(): ChildProcess {
  const child = fork(worker, [], { execArgv: ['--import', 'tsx'], stdio: 'inherit' });
  workers.push(child);
  return child;
}

function ask(child: ChildProcess, request: StressRequest): Promise<StressReply> {
  return new Promise((resolve, reject) => {
    const exited = (code: number | null) => reject(new Error(`worker exited with ${code}`));
    child.once('exit', exited);
    child.once('message', (reply: StressReply) => {
      child.off('exit', exited);
      resolve(reply);
    });
    child.send(request);
  });
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid!;
}

describe('start lock under concurrent real processes', () => {
  it(
    `${STARTERS} starters at once, ${ROUNDS} rounds`,
    async () => {
      const pool = Array.from({ length: STARTERS }, startWorker);
      const root = await mkdtemp(join(tmpdir(), 'emdash-lock-stress-'));
      try {
        for (let round = 0; round < ROUNDS; round += 1) {
          const dir = join(root, String(round));
          const lockPath = join(dir, 'workspace.sock.lock');
          const logPath = join(dir, 'holders.log');
          const insidePath = join(dir, 'inside');
          await mkdir(dir);
          const seed = round % 4;
          if (seed > 0) {
            const content =
              seed === 1
                ? formatLockRecord({
                    pid: await deadPid(),
                    host: LOCK_HOST,
                    identity: 'b:1',
                    id: 'x',
                  })
                : seed === 2
                  ? '12345\n'
                  : '';
            await writeFile(lockPath, content);
            if (seed > 1) {
              const old = new Date(Date.now() - UNIDENTIFIED_LOCK_MAX_AGE_MS - 60_000);
              await utimes(lockPath, old, old);
            }
          }

          const dies = round % 5 === 4 ? 0 : -1;
          const replies = await Promise.all(
            pool.map((child, i) => ask(child, { lockPath, insidePath, logPath, die: i === dies }))
          );
          if (dies >= 0) pool[dies] = startWorker();

          expect(replies.filter((reply) => reply.error !== null)).toEqual([]);
          const log = (await readFile(logPath, 'utf8')).trim().split('\n');
          expect(new Set(log).size).toBe(STARTERS);
          const left = (await readdir(dir)).filter((name) => name !== 'holders.log');
          // A starter that died holding the lock leaves it for the next start to take over.
          expect(left).toEqual(dies >= 0 && left.length > 0 ? ['workspace.sock.lock'] : []);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    30 * 60_000
  );
});

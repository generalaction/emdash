import { fork, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { acquireFileLock } from './lock';
import type { WorkerReply, WorkerRequest } from './testing/lock-worker';

// Real processes on the real file system. The default run is small; LOCK_STRESS_FULL=1 runs
// 50 kills, 30 starters x 300 rounds with random SIGKILLs, and 100 mixed old/new rounds.
const FULL = Boolean(process.env.LOCK_STRESS_FULL);
const workerPath = join(import.meta.dirname, 'testing', 'lock-worker.ts');
const workers = new Set<ChildProcess>();
afterAll(() => workers.forEach((child) => child.kill('SIGKILL')));

function startWorker(): ChildProcess {
  const child = fork(workerPath, [], {
    execArgv: ['--conditions=development', '--import', 'tsx'],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  workers.add(child);
  child.once('exit', () => workers.delete(child));
  return child;
}

/** Resolves with the worker's reply, or null if it is killed first. */
function run(child: ChildProcess, request: WorkerRequest, onHolding?: () => void) {
  return new Promise<WorkerReply | null>((resolve) => {
    const onExit = () => resolve(null);
    const onMessage = (message: WorkerReply | { event: 'holding' }) => {
      if ('event' in message) return onHolding?.();
      child.off('message', onMessage);
      child.off('exit', onExit);
      resolve(message);
    };
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.send(request);
  });
}

async function freshDir(root: string, name: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir);
  return dir;
}

describe('start lock with real processes', () => {
  it('lets the next start in at once after a holder is killed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'emdash-lock-kill-'));
    let slowest = 0;
    try {
      for (let round = 0; round < (FULL ? 50 : 3); round += 1) {
        const dir = await freshDir(root, String(round));
        const child = startWorker();
        await new Promise<void>((holding, failed) => {
          void run(child, { dir, mode: 'new', holdMs: 60_000, timeoutMs: 5_000 }, holding).then(
            (reply) => failed(new Error(`worker ended before holding: ${JSON.stringify(reply)}`))
          );
        });
        child.kill('SIGKILL');
        await new Promise((exited) => child.once('exit', exited));
        const started = performance.now();
        const lock = await acquireFileLock(join(dir, 'workspace.sock.lock'), { timeoutMs: 5_000 });
        slowest = Math.max(slowest, performance.now() - started);
        expect(performance.now() - started).toBeLessThan(1_000);
        await lock.release();
      }
      if (process.env.LOCK_STRESS_REPORT) process.stdout.write(`kill: slowest ${slowest} ms\n`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 600_000);

  it('never has two holders while starts are killed at random', async () => {
    const root = await mkdtemp(join(tmpdir(), 'emdash-lock-chaos-'));
    const starters = FULL ? 30 : 8;
    let pool = Array.from({ length: starters }, startWorker);
    let kills = 0;
    try {
      for (let round = 0; round < (FULL ? 300 : 5); round += 1) {
        const dir = await freshDir(root, String(round));
        const replies = pool.map((child) =>
          run(child, { dir, mode: 'new', holdMs: 1, timeoutMs: 20_000 })
        );
        // At least one kill per round, at a random point.
        const victims = pool.filter(() => Math.random() < 0.15);
        if (victims.length === 0) victims.push(pool[Math.floor(Math.random() * pool.length)]!);
        for (const victim of victims) {
          setTimeout(() => victim.kill('SIGKILL'), Math.random() * 40);
          kills += 1;
        }
        const done = await Promise.all(replies);
        expect(done.filter((reply) => reply?.error).map((reply) => reply?.error)).toEqual([]);
        // After the killing stops, a start gets in within the usual timeout.
        const lock = await acquireFileLock(join(dir, 'workspace.sock.lock'), { timeoutMs: 5_000 });
        await lock.release();
        pool = pool.map((child) =>
          child.exitCode === null && !child.killed ? child : startWorker()
        );
      }
      expect(kills).toBeGreaterThan(0);
      if (process.env.LOCK_STRESS_REPORT) process.stdout.write(`chaos: ${kills} kills\n`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 3_600_000);

  it.runIf(process.getuid?.() !== 0).each(['empty', 'one-page'] as const)(
    'never has two holders with a read-only %s lock database',
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), 'emdash-lock-readonly-'));
      const pair = [startWorker(), startWorker()];
      try {
        const dir = await freshDir(root, 'run');
        const lockPath = join(dir, 'workspace.sock.lock');
        await writeFile(`${lockPath}.db`, '');
        if (kind === 'one-page')
          await (await acquireFileLock(lockPath, { timeoutMs: 0 })).release();
        await chmod(`${lockPath}.db`, 0o444);
        const replies = await Promise.all(
          pair.map((child) => run(child, { dir, mode: 'new', holdMs: 300, timeoutMs: 10_000 }))
        );
        expect(replies.map((reply) => reply?.error)).toEqual([null, null]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    60_000
  );

  it.each(['old first', 'new first'] as const)(
    'never has two new holders with older-server starts mixed in (%s)',
    async (order) => {
      const root = await mkdtemp(join(tmpdir(), 'emdash-lock-mixed-'));
      const pool = [...Array(4)].map(startWorker);
      const oldPool = [...Array(2)].map(startWorker);
      let oldNewOverlaps = 0;
      try {
        for (let round = 0; round < (FULL ? 100 : 3); round += 1) {
          const dir = await freshDir(root, String(round));
          const request = (mode: 'new' | 'old') => ({ dir, mode, holdMs: 2, timeoutMs: 20_000 });
          const groups = [
            () => oldPool.map((child) => run(child, request('old'))),
            () => pool.map((child) => run(child, request('new'))),
          ];
          const replies = (order === 'old first' ? groups : groups.reverse()).flatMap((g) => g());
          const done = await Promise.all(replies);
          expect(done.filter((reply) => reply?.error).map((reply) => reply?.error)).toEqual([]);
          const log = await readFile(join(dir, 'holders.log'), 'utf8');
          oldNewOverlaps += log.split('\n').filter((line) => line.includes('overlap')).length;
        }
        if (process.env.LOCK_STRESS_REPORT) {
          process.stdout.write(`mixed ${order}: old/new overlaps ${oldNewOverlaps}\n`);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    600_000
  );
});

import { execFileSync } from 'node:child_process';
import { closeSync, openSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { systemClock } from '@emdash/shared/scheduling';
import { ManualClock } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BackgroundStepRunner } from './background-steps';
import {
  CP_KILL_GRACE_MS,
  executeCopyArtifacts,
  nodeCopyWriteOps,
  type CopyWriteOps,
} from './copy-artifacts';
import { createRegistryGitContext } from './git-context';
import type { DurableWorkspaceRecord } from './persistence/record-store';

// Cancelling the artifact copy before a worktree is removed: once `cancelCopy` reports the
// copy stopped, nothing is ever written under the worktree again. The first suite cancels
// before and during every write operation the copy performs (recorded through the
// injectable write operations); the second uses real `cp` child processes that keep writing
// while they handle SIGTERM, or ignore it until SIGKILL.

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

async function exists(target: string): Promise<boolean> {
  return fs.lstat(target).then(
    () => true,
    () => false
  );
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const PATTERNS = ['.env', 'dist', 'packages/a/node_modules', 'ignored-link'];

let root: string;
let repoPath: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-copy-cancel-')));
  repoPath = path.join(root, 'repo');
  await fs.mkdir(repoPath);
  git(repoPath, 'init', '--initial-branch=main');
  await fs.writeFile(
    path.join(repoPath, '.gitignore'),
    '.env\ndist/\nnode_modules/\nignored-link\n'
  );
  git(repoPath, 'add', '.');
  git(repoPath, 'commit', '-m', 'initial');
  await fs.writeFile(path.join(repoPath, '.env'), 'SECRET=1\n');
  await fs.mkdir(path.join(repoPath, 'dist'));
  await fs.writeFile(path.join(repoPath, 'dist', 'out.js'), 'out\n');
  await fs.mkdir(path.join(repoPath, 'packages', 'a', 'node_modules', 'dep'), { recursive: true });
  await fs.writeFile(path.join(repoPath, 'packages', 'a', 'node_modules', 'dep', 'i.js'), 'i\n');
  await fs.symlink('/etc', path.join(repoPath, 'ignored-link'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

type Point = { op: number; phase: 'before' | 'during' } | { op: 'never' };

/**
 * Runs the copy for one worktree through the real step runner, with write operations that
 * record every call and trigger a delete at `point`. The delete is what `deleteWorktree`
 * does: cancel, and remove the worktree only when the copy reports it stopped.
 */
async function runWithDeleteAt(worktreePath: string, point: Point) {
  const real = nodeCopyWriteOps(systemClock);
  const calls: string[] = [];
  let deleteDone = false;
  const writesAfterDelete: string[] = [];
  let deleting: Promise<void> | undefined;
  let next = 0;
  // Set below, before the copy (and so any write operation) can run.
  const holder: { runner?: BackgroundStepRunner } = {};
  const startDelete = () => {
    deleting ??= holder.runner!.cancelCopy('wt').then(async (stopped) => {
      expect(stopped).toBe(true);
      await fs.rm(worktreePath, { recursive: true, force: true });
      deleteDone = true;
    });
  };
  const recorded =
    <A extends unknown[], R>(name: string, op: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const index = next++;
      if (deleteDone) writesAfterDelete.push(`${name} ${String(args[0])}`);
      calls.push(name);
      if (point.op === index && point.phase === 'before') startDelete();
      const result = op(...args);
      if (point.op === index && point.phase === 'during') startDelete();
      const value = await result;
      if (deleteDone) writesAfterDelete.push(`${name} finished after the delete`);
      return value;
    };
  const ops: CopyWriteOps = {
    mkdir: recorded('mkdir', real.mkdir),
    rm: recorded('rm', real.rm),
    rename: recorded('rename', real.rename),
    symlink: recorded('symlink', real.symlink),
    cloneTree: recorded('cloneTree', real.cloneTree),
    copyTree: recorded('copyTree', real.copyTree),
  };
  const gitContext = createRegistryGitContext();
  const records: DurableWorkspaceRecord[] = [
    record({ id: 'repo', kind: 'repository', path: repoPath, parentId: null, lifecycle: null }),
    record({ id: 'wt', path: worktreePath }),
  ];
  const runner = new BackgroundStepRunner({
    records: {
      get: (id) => records.find((candidate) => candidate.id === id),
      list: () => records,
    },
    steps: { update: async () => undefined },
    scans: { mute: () => () => undefined, settle: () => undefined },
    git: gitContext,
    executors: {
      copy: (input) => executeCopyArtifacts({ git: gitContext, ops, ...input }),
      push: async () => ({ status: 'succeeded' }),
      fetch: async () => ({ status: 'succeeded' }),
    },
  });
  holder.runner = runner;
  const handle = runner.ensureRunning('wt');
  await handle.settled;
  if (point.op === 'never') startDelete();
  await deleting;
  return { calls, writesAfterDelete };
}

function record(overrides: Partial<DurableWorkspaceRecord>): DurableWorkspaceRecord {
  return {
    id: 'wt',
    kind: 'worktree',
    path: '',
    parentId: 'repo',
    origin: 'registered',
    gitAdminName: null,
    observedStatus: 'present',
    creation: { branch: 'b', baseRef: 'main', requestedPath: '' },
    lastCreateOutcome: { status: 'succeeded', at: 1 },
    lifecycle: {
      steps: [
        { id: 'copy-artifacts', status: 'pending', startedAt: null, finishedAt: null, params: {} },
      ],
      preservePatterns: PATTERNS,
    },
    lastRemovalAttempt: null,
    git: null,
    lastActivatedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastObservedAt: 1,
    ...overrides,
  };
}

describe('artifact copy cancelled at every write operation', () => {
  it('writes nothing under the worktree once the delete has removed it', async () => {
    const dry = path.join(root, 'wt-dry');
    await fs.mkdir(dry);
    const { calls } = await runWithDeleteAt(dry, { op: 'never' });
    // Every kind of write the copy makes is exercised.
    // Without a copy-on-write tier (Windows) every entry falls back to the in-process copy.
    const cow = process.platform === 'linux' || process.platform === 'darwin';
    expect(new Set(calls)).toEqual(
      new Set(['mkdir', 'rm', 'rename', 'symlink', 'cloneTree', ...(cow ? [] : ['copyTree'])])
    );

    const points: Point[] = calls.flatMap((_, op) => [
      { op, phase: 'before' as const },
      { op, phase: 'during' as const },
    ]);
    for (const [index, point] of points.entries()) {
      const worktreePath = path.join(root, `wt-${index}`);
      await fs.mkdir(worktreePath);
      const { writesAfterDelete } = await runWithDeleteAt(worktreePath, point);
      expect({ point, writesAfterDelete }).toEqual({ point, writesAfterDelete: [] });
      expect({ point, recreated: await exists(worktreePath) }).toEqual({ point, recreated: false });
    }
  }, 60_000);
});

describe('a cancelled cp child process', () => {
  let fakeBin: string;
  let savedPath: string | undefined;

  beforeEach(async () => {
    fakeBin = path.join(root, 'bin');
    await fs.mkdir(fakeBin);
    savedPath = process.env.PATH;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
  });

  /**
   * A `cp` that announces itself through a FIFO once its signal handling is in place, then
   * copies nothing until it is stopped; `onTerm` runs when it receives SIGTERM.
   */
  async function installCp(onTerm: string): Promise<{ ready: string; pidFile: string }> {
    const ready = path.join(root, 'ready.fifo');
    const pidFile = path.join(root, 'cp.pid');
    execFileSync('mkfifo', [ready]);
    await fs.writeFile(
      path.join(fakeBin, 'cp'),
      [
        '#!/bin/sh',
        'for last; do :; done',
        `echo $$ > '${pidFile}'`,
        `trap '${onTerm}' TERM`,
        'mkdir -p "$last" && echo early > "$last/early"',
        `echo ready > '${ready}'`,
        'while :; do sleep 0.05; done',
      ].join('\n'),
      { mode: 0o755 }
    );
    process.env.PATH = `${fakeBin}${path.delimiter}${savedPath ?? ''}`;
    return { ready, pidFile };
  }

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'returns only after the child has exited, including the writes it makes on SIGTERM',
    async () => {
      const worktreePath = path.join(root, 'wt');
      await fs.mkdir(worktreePath);
      // The child writes into its staging copy and then a marker while handling SIGTERM.
      const marker = path.join(root, 'late-marker');
      const { ready, pidFile } = await installCp(
        `sleep 0.3; echo late > "$last/late"; echo done > ${marker}; exit 143`
      );
      const controller = new AbortController();
      const copying = executeCopyArtifacts({
        git: createRegistryGitContext(),
        repositoryPath: repoPath,
        worktreePath,
        preservePatterns: ['dist'],
        signal: controller.signal,
      });
      await fs.readFile(ready, 'utf8');
      controller.abort();

      expect(await copying).toEqual({ status: 'failed', message: 'Cancelled' });
      const pid = Number(await fs.readFile(pidFile, 'utf8'));
      // The child finished its last writes before the copy returned, and is gone; the copy
      // then removed its partial staging entry.
      expect({
        lateWritesBeforeReturn: await exists(marker),
        alive: alive(pid),
        staging: await exists(path.join(worktreePath, 'dist.emdash-clone-tmp')),
      }).toEqual({ lateWritesBeforeReturn: true, alive: false, staging: false });
    }
  );

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'kills a child that ignores SIGTERM after the grace period, and waits for it',
    async () => {
      const worktreePath = path.join(root, 'wt');
      await fs.mkdir(worktreePath);
      const { ready, pidFile } = await installCp('');
      const clock = new ManualClock(0);
      const controller = new AbortController();
      let returned = false;
      const copying = executeCopyArtifacts({
        git: createRegistryGitContext(),
        repositoryPath: repoPath,
        worktreePath,
        preservePatterns: ['dist'],
        signal: controller.signal,
        clock,
      }).finally(() => {
        returned = true;
      });
      await fs.readFile(ready, 'utf8');
      const pid = Number(await fs.readFile(pidFile, 'utf8'));
      controller.abort();
      await clock.advanceBy(CP_KILL_GRACE_MS - 1);
      expect({ returned, alive: alive(pid) }).toEqual({ returned: false, alive: true });

      await clock.advanceBy(1);
      expect(await copying).toEqual({ status: 'failed', message: 'Cancelled' });
      expect(alive(pid)).toBe(false);
    }
  );

  // POSIX only: a shell and a `#!/bin/sh` cp.
  it.skipIf(process.platform === 'win32').each([
    ['missing', null],
    ['not executable', 0o644],
  ] as const)('falls back to the in-process copy when cp is %s, and settles', async (_, mode) => {
    // Only git on PATH (and, for the second case, a cp that cannot be executed).
    await fs.symlink(
      execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(),
      path.join(fakeBin, 'git')
    );
    if (mode !== null) await fs.writeFile(path.join(fakeBin, 'cp'), '#!/bin/sh\n', { mode });
    process.env.PATH = fakeBin;
    const worktreePath = path.join(root, 'wt');
    await fs.mkdir(worktreePath);

    const outcome = await executeCopyArtifacts({
      git: createRegistryGitContext(),
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['dist'],
    });

    expect(outcome).toMatchObject({ status: 'succeeded', engine: 'copy', entries: 1 });
    expect(await fs.readFile(path.join(worktreePath, 'dist', 'out.js'), 'utf8')).toBe('out\n');
  });

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'rejects without an unhandled error when cp cannot start for lack of descriptors',
    async () => {
      const worktreePath = path.join(root, 'wt');
      await fs.mkdir(worktreePath);
      const descriptors: number[] = [];
      let cloning: Promise<void>;
      try {
        // Take every free descriptor, so spawning cp fails with EMFILE.
        for (;;) descriptors.push(openSync('/dev/null', 'r'));
      } catch {
        // EMFILE: none left.
      } finally {
        cloning = nodeCopyWriteOps(new ManualClock(0)).cloneTree(
          path.join(repoPath, 'dist'),
          path.join(worktreePath, 'dist.emdash-clone-tmp')
        );
        // The failure is reported on the next tick: free the descriptors after that.
        await cloning.catch(() => undefined);
        for (const fd of descriptors) closeSync(fd);
      }
      await expect(cloning).rejects.toMatchObject({ code: 'EMFILE' });
    },
    60_000
  );
});

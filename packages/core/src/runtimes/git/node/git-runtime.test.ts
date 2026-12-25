import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { gitContract } from '#runtimes/git/api';
import type { GitAllocationGraph } from '#runtimes/git/node/allocation/allocation-graph';
import { GitCheckoutRuntime } from '#runtimes/git/node/checkout/checkout-runtime';
import { GitLogParseError, GitRevisionValidationError } from '#runtimes/git/node/checkout/errors';
import { GitRepository } from '#runtimes/git/node/repository/git-repository';
import { GitRepositoryRuntime } from '#runtimes/git/node/repository/repository-runtime';
import { hostPath } from '#runtimes/git/node/testing/paths';
import { ExecError, type BoundExec } from '#services/exec/api';
import type { IWatchService } from '#services/fs-watch/api';
import { GitRuntime } from './index';

const execFileAsync = promisify(execFile);

async function makeRepo(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), 'emdash-shared-runtime-'));
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
  await writeFile(path.join(repo, 'INITIAL.md'), '# Initial\n', 'utf8');
  await execFileAsync('git', ['add', 'INITIAL.md'], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: repo });
  return repo;
}

async function makeRecordingGitExecutable(): Promise<{ executable: string; logPath: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'emdash-shared-runtime-git-bin-'));
  const executable = path.join(dir, 'git-wrapper.sh');
  const logPath = path.join(dir, 'git-calls.log');
  await writeFile(
    executable,
    ['#!/bin/sh', `printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}`, 'exec git "$@"', ''].join(
      '\n'
    ),
    'utf8'
  );
  await chmod(executable, 0o755);
  return { executable, logPath };
}

const checkoutSelector = (root: string) => ({ checkout: hostPath(root) });
const repositorySelector = (root: string) => ({ repository: hostPath(root) });

function createNoopWatcher(): IWatchService {
  return {
    watch: () => ({
      ready: async () => ok(undefined),
      release: async () => {},
    }),
    dispose: async () => {},
  };
}

function createFailingExec(error: unknown): BoundExec {
  return {
    file: 'git',
    cwd: '/',
    async exec() {
      throw error;
    },
    async execStreaming() {
      throw error;
    },
    async execBuffer() {
      throw error;
    },
    spawn() {
      throw error;
    },
    withCwd() {
      return this;
    },
  };
}

describe('GitRuntime', () => {
  it('maps malformed log output to a git_error result', async () => {
    const checkoutRoot = path.join(tmpdir(), 'emdash-checkout');
    const checkoutRuntime = new GitCheckoutRuntime({
      useCheckout: async (_selector: unknown, run: (checkout: unknown) => Promise<unknown>) =>
        run({
          getLog: async () => {
            throw new GitLogParseError('malformed record');
          },
          getCommitFiles: async () => {
            throw new GitRevisionValidationError('--unsafe');
          },
        }),
    } as unknown as GitAllocationGraph);

    await expect(checkoutRuntime.getLog(checkoutSelector(checkoutRoot))).resolves.toEqual({
      success: false,
      error: {
        type: 'git_error',
        message: 'Invalid git log output: malformed record',
      },
    });
    await expect(
      checkoutRuntime.getCommitFiles({ ...checkoutSelector(checkoutRoot), hash: '--unsafe' })
    ).resolves.toEqual({
      success: false,
      error: {
        type: 'git_error',
        message: "Invalid git revision: unsafe revision '--unsafe'",
      },
    });
  });

  it('maps truncated worktree list output to a git_error result', async () => {
    const exec = {
      file: 'git-truncated-worktree-list',
      exec: async () => ({ stdout: 'worktree /repo\0HEAD 123\0branch refs/heads/main' }),
    } as unknown as BoundExec;
    const repository = new GitRepository({ identity: {} as never, exec });
    const repositoryRuntime = new GitRepositoryRuntime({
      useRepository: async (_selector: unknown, run: (repository: unknown) => Promise<unknown>) =>
        run(repository),
    } as unknown as GitAllocationGraph);

    const result = await repositoryRuntime.listWorktrees(
      repositorySelector(path.join(tmpdir(), 'emdash-repo'))
    );

    expect(result).toMatchObject({ success: false, error: { type: 'git_error' } });
  });

  it('owns the live-model hosts served by the standard Git contract', async () => {
    const runtime = new GitRuntime({ watcher: createNoopWatcher() });

    try {
      expect(runtime.repository.model.contract.id).toBe(gitContract.repository.model.id);
      expect(runtime.checkout.model.contract.id).toBe(gitContract.checkout.model.id);
    } finally {
      await runtime.dispose();
    }
  });

  it('inspects repository and non-repository paths without opening live models', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'emdash-shared-runtime-plain-'));
    const repo = await makeRepo();
    const runtime = new GitRuntime();

    try {
      await expect(runtime.provisioning.inspectPath(hostPath(directory))).resolves.toEqual({
        success: true,
        data: { kind: 'not-repository', path: hostPath(directory) },
      });
      await expect(runtime.provisioning.inspectPath(hostPath(repo))).resolves.toMatchObject({
        success: true,
        data: {
          kind: 'repository',
          rootPath: hostPath(await realpath(repo)),
          baseRef: 'main',
        },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('inspects paths with git -C instead of spawning inside the target directory', async () => {
    const repo = await makeRepo();
    const { executable, logPath } = await makeRecordingGitExecutable();
    const runtime = new GitRuntime({ executable });

    try {
      await expect(runtime.provisioning.inspectPath(hostPath(repo))).resolves.toMatchObject({
        success: true,
        data: {
          kind: 'repository',
          rootPath: hostPath(await realpath(repo)),
        },
      });
    } finally {
      await runtime.dispose();
    }

    const calls = (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean);
    expect(calls[0]).toBe(`-C ${repo} rev-parse --is-inside-work-tree`);
  });

  it('does not classify git inspection failures as non-repositories', async () => {
    const targetPath = '/Volumes/Data/dev/myapp';
    const error = new ExecError(
      'git',
      ['-C', targetPath, 'rev-parse', '--is-inside-work-tree'],
      128,
      '',
      `fatal: cannot change to '${targetPath}': Permission denied`
    );
    const runtime = new GitRuntime({
      exec: createFailingExec(error),
      watcher: createNoopWatcher(),
    });

    try {
      await expect(runtime.provisioning.inspectPath(hostPath(targetPath))).resolves.toEqual({
        success: false,
        error: {
          type: 'inspect-failed',
          path: hostPath(targetPath),
          message: `fatal: cannot change to '${targetPath}': Permission denied`,
        },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('does not classify bare repositories as project worktrees', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'emdash-shared-runtime-bare-'));
    await execFileAsync('git', ['init', '--bare'], { cwd: directory });
    const runtime = new GitRuntime();

    try {
      await expect(runtime.provisioning.inspectPath(hostPath(directory))).resolves.toEqual({
        success: true,
        data: { kind: 'not-repository', path: hostPath(directory) },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('does not offer initialization for a broken gitfile', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'emdash-broken-gitfile-'));
    const gitfile = 'gitdir: missing-git-directory\n';
    await writeFile(path.join(directory, '.git'), gitfile);
    const runtime = new GitRuntime({ watcher: createNoopWatcher() });
    try {
      const expected = {
        success: false,
        error: {
          type: 'inspect-failed',
          // Git 2.56 reworded the broken-gitfile error.
          message: expect.stringMatching(
            /not a git repository:|gitfile does not point to a valid repository:/
          ),
        },
      };
      await expect(runtime.provisioning.inspectPath(hostPath(directory))).resolves.toMatchObject(
        expected
      );
      await expect(
        runtime.provisioning.ensureRepository(hostPath(directory), { initIfMissing: true })
      ).resolves.toMatchObject(expected);
      expect(await readFile(path.join(directory, '.git'), 'utf8')).toBe(gitfile);
    } finally {
      await runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    [127, 'git launcher: command not found'],
    [128, 'fatal: bad config line 1 in file .git/config'],
    [128, 'fatal: detected dubious ownership in repository'],
    [null, 'spawn git ENOENT'],
    [null, 'Timed out after 10000ms'],
  ])('keeps inspection failure %s: %s', async (exitCode, stderr) => {
    const runtime = new GitRuntime({
      exec: createFailingExec(new ExecError('git', [], exitCode, '', stderr)),
      watcher: createNoopWatcher(),
    });
    try {
      await expect(runtime.provisioning.inspectPath(hostPath('/repo'))).resolves.toMatchObject({
        success: false,
        error: { type: 'inspect-failed', message: stderr },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps a failure after successful discovery instead of offering initialization', async () => {
    const failure = new ExecError(
      'git',
      [],
      128,
      '',
      'fatal: not a git repository (or any of the parent directories): .git'
    );
    const exec = createFailingExec(failure);
    vi.spyOn(exec, 'exec').mockResolvedValueOnce({ stdout: 'true\n', stderr: '' });
    const runtime = new GitRuntime({ exec, watcher: createNoopWatcher() });
    try {
      await expect(runtime.provisioning.inspectPath(hostPath('/repo'))).resolves.toMatchObject({
        success: false,
        error: { type: 'inspect-failed', message: failure.stderr },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects malformed discovery output without initializing a repository', async () => {
    const exec = createFailingExec(new Error('Unexpected command'));
    const run = vi.spyOn(exec, 'exec').mockResolvedValue({ stdout: 'unexpected\n', stderr: '' });
    const runtime = new GitRuntime({ exec, watcher: createNoopWatcher() });
    try {
      await expect(
        runtime.provisioning.ensureRepository(hostPath('/repo'), { initIfMissing: true })
      ).resolves.toMatchObject({
        success: false,
        error: {
          type: 'inspect-failed',
          message: expect.stringContaining('Unexpected git rev-parse output'),
        },
      });
      expect(run).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it('returns selector resolution failures through the declared result channel', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'emdash-shared-runtime-non-repo-'));
    const runtime = new GitRuntime({ watcher: createNoopWatcher() });

    try {
      await expect(
        runtime.checkout.getLog({ ...checkoutSelector(directory), options: { limit: 1 } })
      ).resolves.toMatchObject({
        success: false,
        error: { type: 'resolution_failed', path: hostPath(directory) },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps unexpected resource construction failures thrown', async () => {
    const repo = await makeRepo();
    const failure = new TypeError('watch construction bug');
    const watcher: IWatchService = {
      watch: () => {
        throw failure;
      },
      dispose: async () => {},
    };
    const runtime = new GitRuntime({ watcher });

    try {
      await expect(
        runtime.checkout.getLog({ ...checkoutSelector(repo), options: { limit: 1 } })
      ).rejects.toBe(failure);
    } finally {
      await runtime.dispose();
    }
  });

  it('can initialize a missing repository when explicitly requested', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'emdash-shared-runtime-init-'));
    const runtime = new GitRuntime();

    try {
      await expect(runtime.provisioning.ensureRepository(hostPath(directory))).resolves.toEqual({
        success: false,
        error: { type: 'not-repository', path: hostPath(directory) },
      });

      const ensured = await runtime.provisioning.ensureRepository(hostPath(directory), {
        initIfMissing: true,
      });

      expect(ensured).toMatchObject({
        success: true,
        data: {
          kind: 'repository',
          rootPath: hostPath(await realpath(directory)),
        },
      });
      await expect(runtime.provisioning.inspectPath(hostPath(directory))).resolves.toMatchObject({
        success: true,
        data: {
          kind: 'repository',
          rootPath: hostPath(await realpath(directory)),
        },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('can clone a repository and return its inspected identity', async () => {
    const source = await makeRepo();
    await writeFile(path.join(source, 'README.md'), '# Test\n', 'utf8');
    await execFileAsync('git', ['add', 'README.md'], { cwd: source });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: source });

    const parent = await mkdtemp(path.join(tmpdir(), 'emdash-shared-runtime-clone-'));
    const target = path.join(parent, 'repo');
    const runtime = new GitRuntime();

    try {
      const result = await runtime.provisioning.cloneRepository(source, hostPath(target));

      expect(result).toMatchObject({
        success: true,
        data: {
          kind: 'repository',
          rootPath: hostPath(await realpath(target)),
          baseRef: 'origin/main',
        },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects an option-like clone URL before invoking Git', async () => {
    const runtime = new GitRuntime();
    const target = path.join(tmpdir(), 'emdash-option-like-clone');
    try {
      await expect(
        runtime.provisioning.cloneRepository('-unsafe', hostPath(target))
      ).resolves.toEqual({
        success: false,
        error: {
          type: 'git_error',
          message: "Invalid git remote URL: unsafe URL '-unsafe'",
        },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('creates a missing destination parent before cloning', async () => {
    const source = await makeRepo();
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-shared-runtime-clone-parent-'));
    const target = path.join(root, 'missing', 'nested', 'repo');
    const runtime = new GitRuntime();

    try {
      const result = await runtime.provisioning.cloneRepository(source, hostPath(target));

      expect(result).toMatchObject({ success: true });
      if (!result.success) return;
      expect(result.data).toMatchObject({
        kind: 'repository',
        rootPath: hostPath(await realpath(target)),
        baseRef: 'origin/main',
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('deduplicates repositories by common git dir across linked checkout leases', async () => {
    const repo = await makeRepo();
    const linked = await mkdtemp(path.join(tmpdir(), 'emdash-shared-runtime-linked-'));
    await execFileAsync('git', ['worktree', 'add', linked, '-b', 'feature'], { cwd: repo });

    const watcher = createNoopWatcher();
    const runtime = new GitRuntime({ watcher });
    try {
      const mainRepositoryLease = runtime.repository.model.acquireState(
        repositorySelector(repo),
        'refs'
      );
      const linkedRepositoryLease = runtime.repository.model.acquireState(
        repositorySelector(linked),
        'refs'
      );
      const linkedCheckoutLease = runtime.checkout.model.acquireState(
        checkoutSelector(linked),
        'head'
      );
      const [mainRepository, linkedRepository] = await Promise.all([
        mainRepositoryLease.ready(),
        linkedRepositoryLease.ready(),
        linkedCheckoutLease.ready(),
      ]);

      expect(await linkedRepository.snapshot()).toMatchObject({
        data: (await mainRepository.snapshot()).data,
      });

      await linkedCheckoutLease.release();
      await linkedRepositoryLease.release();
      await mainRepositoryLease.release();
    } finally {
      await runtime.dispose();
      await watcher.dispose();
    }
  });

  it('waits for repository watcher release during dispose', async () => {
    const repo = await makeRepo();
    const releaseGate = deferred<void>();
    let releaseStarted = 0;
    const watcher: IWatchService = {
      watch: () => ({
        ready: async () => ok(undefined),
        release: async () => {
          releaseStarted += 1;
          await releaseGate.promise;
        },
      }),
      dispose: async () => {},
    };
    const runtime = new GitRuntime({ watcher });

    const lease = runtime.repository.model.acquireState(repositorySelector(repo), 'refs');
    await lease.ready();

    const dispose = runtime.dispose();
    let disposed = false;
    void dispose.then(() => {
      disposed = true;
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(releaseStarted).toBe(1);
    expect(disposed).toBe(false);

    releaseGate.resolve();
    await dispose;
    await lease.release();
    expect(disposed).toBe(true);
  });

  it('resolves git identity once when opening a cold checkout', async () => {
    const repo = await makeRepo();
    const { executable, logPath } = await makeRecordingGitExecutable();
    const runtime = new GitRuntime({ executable, watcher: createNoopWatcher() });

    try {
      const lease = runtime.checkout.model.acquireState(checkoutSelector(repo), 'head');
      await lease.ready();
      await lease.release();
    } finally {
      await runtime.dispose();
    }

    const calls = (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean);
    // Identity resolution (toplevel + 3 path lookups) runs once, shared by the
    // repository and checkout constructions.
    expect(calls.filter((call) => call.startsWith('rev-parse --show-toplevel'))).toHaveLength(1);
    expect(
      calls.filter((call) => call.startsWith('rev-parse --path-format=absolute'))
    ).toHaveLength(3);
  });
});

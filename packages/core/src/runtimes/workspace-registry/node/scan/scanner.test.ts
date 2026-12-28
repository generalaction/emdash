import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRegistryGitContext } from '../git-context';
import type { DurableWorkspaceRecord } from '../persistence/record-store';
import { RegistryScanner, type ScanLanding } from './scanner';

const runGit = promisify(execFile);

// The scanner in isolation (spec: registry-runtime-carveout): everything it
// learns lands through the ScanLanding port, so a fake landing observes the whole
// behavior — lane serialization, idle gating, cache eviction, and the positive
// assertion that a failed observation lands nothing.

function record(overrides: Partial<DurableWorkspaceRecord> = {}): DurableWorkspaceRecord {
  return {
    id: 'ws-1',
    kind: 'worktree',
    path: '/tmp/nowhere',
    parentId: null,
    origin: 'registered',
    gitAdminName: null,
    observedStatus: 'present',
    creation: null,
    lastCreateOutcome: null,
    lifecycle: null,
    lastRemovalAttempt: null,
    git: null,
    lastActivatedAt: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    lastObservedAt: 1_000,
    ...overrides,
  };
}

type LandingLog = {
  observations: string[];
  observationPatches: Map<string, Partial<DurableWorkspaceRecord>[]>;
  vanished: string[];
  refreshed: string[];
  events: string[];
};

function fakeLanding(records: DurableWorkspaceRecord[]): { landing: ScanLanding; log: LandingLog } {
  const byId = new Map(records.map((entry) => [entry.id, entry]));
  const log: LandingLog = {
    observations: [],
    observationPatches: new Map(),
    vanished: [],
    refreshed: [],
    events: [],
  };
  const landing: ScanLanding = {
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
    observation: async (id, patch) => {
      log.observations.push(id);
      const patches = log.observationPatches.get(id) ?? [];
      patches.push(patch);
      log.observationPatches.set(id, patches);
      log.events.push(`observation:${id}`);
    },
    vanished: async (id) => {
      log.vanished.push(id);
    },
    adoption: async () => false,
    refreshConfig: async (id) => {
      log.refreshed.push(id);
      log.events.push(`config:${id}`);
    },
  };
  return { landing, log };
}

describe('RegistryScanner', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'scanner-')));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function standaloneRecord(id: string): Promise<DurableWorkspaceRecord> {
    const workspacePath = path.join(root, id);
    await fs.mkdir(workspacePath, { recursive: true });
    return record({ id, path: workspacePath });
  }

  async function git(cwd: string, ...args: string[]): Promise<void> {
    await runGit('git', args, { cwd });
  }

  it('passes full-observation caches through the default observe seam', async () => {
    const repositoryPath = path.join(root, 'repo');
    const firstWorktreePath = path.join(root, 'worktree-one');
    const secondWorktreePath = path.join(root, 'worktree-two');
    await fs.mkdir(repositoryPath, { recursive: true });
    await git(repositoryPath, 'init', '--initial-branch=main');
    await git(repositoryPath, 'config', 'user.email', 'test@example.com');
    await git(repositoryPath, 'config', 'user.name', 'Test');
    await fs.writeFile(path.join(repositoryPath, 'tracked.txt'), 'tracked\n');
    await git(repositoryPath, 'add', '.');
    await git(repositoryPath, 'commit', '-m', 'init');
    await git(repositoryPath, 'remote', 'add', 'origin', 'https://example.com/repo.git');
    await git(repositoryPath, 'config', 'branch.main.remote', 'origin');
    await git(repositoryPath, 'config', 'branch.main.merge', 'refs/heads/main');
    await git(repositoryPath, 'worktree', 'add', '-q', '-b', 'one', firstWorktreePath);
    await git(repositoryPath, 'worktree', 'add', '-q', '-b', 'two', secondWorktreePath);
    for (const [worktreePath, branch] of [
      [firstWorktreePath, 'one'],
      [secondWorktreePath, 'two'],
    ] as const) {
      await git(worktreePath, 'config', `branch.${branch}.remote`, 'origin');
      await git(worktreePath, 'config', `branch.${branch}.merge`, 'refs/heads/main');
    }

    const repository = record({ id: 'repo', kind: 'repository', path: repositoryPath });
    const firstWorktree = record({
      id: 'worktree-one',
      path: firstWorktreePath,
      parentId: repository.id,
    });
    const secondWorktree = record({
      id: 'worktree-two',
      path: secondWorktreePath,
      parentId: repository.id,
    });
    const { landing } = fakeLanding([repository, firstWorktree, secondWorktree]);
    const gitContext = createRegistryGitContext();
    const originalExec = gitContext.exec;
    let remoteUrlLookups = 0;
    gitContext.exec = (cwd, options) => {
      const bound = originalExec(cwd, options);
      return {
        ...bound,
        exec: async (args, execOptions) => {
          if (args[0] === 'remote' && args[1] === 'get-url') remoteUrlLookups += 1;
          return bound.exec(args, execOptions);
        },
      };
    };

    const scanner = new RegistryScanner(landing, { git: gitContext });
    await scanner.executeScanRequest({ kind: 'repository', id: repository.id });

    expect(remoteUrlLookups).toBe(1);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reuses unchanged untracked line counts through the default observe seam',
    async () => {
      const workspacePath = path.join(root, 'cached-workspace');
      await fs.mkdir(workspacePath, { recursive: true });
      await git(workspacePath, 'init', '--initial-branch=main');
      await git(workspacePath, 'config', 'user.email', 'test@example.com');
      await git(workspacePath, 'config', 'user.name', 'Test');
      await fs.writeFile(path.join(workspacePath, 'tracked.txt'), 'tracked\n');
      await git(workspacePath, 'add', '.');
      await git(workspacePath, 'commit', '-m', 'init');
      const untrackedPath = path.join(workspacePath, 'untracked.txt');
      await fs.writeFile(untrackedPath, 'one\ntwo\n');

      const target = record({ id: 'ws-cache', path: workspacePath });
      const { landing, log } = fakeLanding([target]);
      const scanner = new RegistryScanner(landing, { git: createRegistryGitContext() });

      await scanner.scanRecord(target.id);
      const mode = (await fs.stat(untrackedPath)).mode & 0o777;
      await fs.chmod(untrackedPath, 0o000);
      try {
        await scanner.scanRecord(target.id);
      } finally {
        await fs.chmod(untrackedPath, mode);
      }

      const observations = log.observationPatches.get(target.id) ?? [];
      expect(observations).toHaveLength(2);
      expect(observations[0]?.git?.diffStats?.added).toBe(2);
      expect(observations[1]?.git?.diffStats?.added).toBe(2);
    }
  );

  it('loads config before publishing a present standalone scan observation', async () => {
    const target = await standaloneRecord('ws-configured');
    const { landing, log } = fakeLanding([target]);
    const scanner = new RegistryScanner(landing, {
      git: createRegistryGitContext(),
      observe: { full: async () => null, refs: async () => null },
    });

    await scanner.scanRecord(target.id);

    expect(log.events).toEqual([`config:${target.id}`, `observation:${target.id}`]);
  });

  it('observes surviving worktrees when a repository request finds their parent missing', async () => {
    const repository = record({
      id: 'repo-missing',
      kind: 'repository',
      path: path.join(root, 'missing-repository'),
    });
    const worktree = await standaloneRecord('wt-survives');
    worktree.parentId = repository.id;
    const { landing, log } = fakeLanding([repository, worktree]);
    const scanner = new RegistryScanner(landing, {
      git: createRegistryGitContext(),
      observe: { full: async () => null, refs: async () => null },
    });

    await scanner.executeScanRequest({ kind: 'repository', id: repository.id });

    expect(log.vanished).toEqual([repository.id]);
    expect(log.events).toEqual([`config:${worktree.id}`, `observation:${worktree.id}`]);
  });

  it('does not sweep an enclosing repository when a repository request finds a directory', async () => {
    await git(root, 'init', '--initial-branch=main');
    // Its .git was removed after the scan was requested; `root` now encloses it.
    const directory = await standaloneRecord('former-repository');
    directory.kind = 'directory';
    await git(root, 'config', 'user.email', 'test@example.com');
    await git(root, 'config', 'user.name', 'Test');
    await git(root, 'commit', '--allow-empty', '-m', 'init');
    await git(root, 'worktree', 'add', path.join(root, 'enclosing-worktree'));
    const { landing, log } = fakeLanding([directory]);
    const adopted: string[] = [];
    const scanner = new RegistryScanner(
      {
        ...landing,
        adoption: async (entry) => {
          adopted.push(entry.path);
          return true;
        },
      },
      { git: createRegistryGitContext() }
    );

    await scanner.executeScanRequest({ kind: 'repository', id: directory.id });

    expect(adopted).toEqual([]);
    expect(log.observationPatches.get(directory.id)).toEqual([
      { observedStatus: 'present', git: null },
    ]);
  });

  it('a content request observes only that worktree — no sibling or repository sweep', async () => {
    const repository = await standaloneRecord('repo-content');
    repository.kind = 'repository';
    const worktree = await standaloneRecord('wt-content');
    worktree.parentId = repository.id;
    worktree.git = { locked: true, prunable: false } as DurableWorkspaceRecord['git'];
    const sibling = await standaloneRecord('wt-sibling');
    sibling.parentId = repository.id;
    const { landing, log } = fakeLanding([repository, worktree, sibling]);
    const observed: { path: string; locked: boolean | undefined }[] = [];
    const scanner = new RegistryScanner(landing, {
      git: createRegistryGitContext(),
      observe: {
        full: async (workspacePath, listing) => {
          observed.push({ path: workspacePath, locked: listing?.locked });
          return null;
        },
        refs: async () => null,
      },
    });

    await scanner.executeScanRequest({ kind: 'workspace', id: worktree.id, mode: 'content' });

    // Locked/prunable come from the listing, which a content scan skips: carried forward.
    expect(observed).toEqual([{ path: worktree.path, locked: true }]);
    expect(log.events).toEqual([`config:${worktree.id}`, `observation:${worktree.id}`]);
  });

  it('a content request for a repository observes only the main checkout', async () => {
    const repository = await standaloneRecord('repo-main');
    repository.kind = 'repository';
    const worktree = await standaloneRecord('wt-child');
    worktree.parentId = repository.id;
    const { landing, log } = fakeLanding([repository, worktree]);
    const observed: string[] = [];
    const scanner = new RegistryScanner(landing, {
      git: createRegistryGitContext(),
      observe: {
        full: async (workspacePath) => {
          observed.push(workspacePath);
          return null;
        },
        refs: async () => null,
      },
    });

    await scanner.executeScanRequest({ kind: 'workspace', id: repository.id, mode: 'content' });

    expect(observed).toEqual([repository.path]);
    expect(log.observations).toEqual([repository.id]);
  });

  it('a ref-only request takes a full observation when there is no dirty state to carry', async () => {
    const unobserved = await standaloneRecord('wt-unobserved');
    const observed = await standaloneRecord('wt-observed');
    observed.git = { dirty: true } as DurableWorkspaceRecord['git'];
    const { landing } = fakeLanding([unobserved, observed]);
    const calls: string[] = [];
    const scanner = new RegistryScanner(landing, {
      git: createRegistryGitContext(),
      observe: {
        full: async (workspacePath) => {
          calls.push(`full:${path.basename(workspacePath)}`);
          return null;
        },
        refs: async (workspacePath) => {
          calls.push(`refs:${path.basename(workspacePath)}`);
          return null;
        },
      },
    });

    await scanner.executeScanRequest({ kind: 'workspace', id: unobserved.id, mode: 'refs' });
    await scanner.executeScanRequest({ kind: 'workspace', id: observed.id, mode: 'refs' });

    // The refs path would report the never-observed worktree as clean.
    expect(calls).toEqual(['full:wt-unobserved', 'refs:wt-observed']);
  });

  it('a content request for a vanished worktree falls back to the reconcile pass', async () => {
    const repository = await standaloneRecord('repo-reconcile');
    repository.kind = 'repository';
    const worktree = record({
      id: 'wt-gone',
      path: path.join(root, 'wt-gone'),
      parentId: repository.id,
    });
    const { landing, log } = fakeLanding([repository, worktree]);
    const scanner = new RegistryScanner(landing, {
      git: createRegistryGitContext(),
      observe: { full: async () => null, refs: async () => null },
    });

    await scanner.executeScanRequest({ kind: 'workspace', id: worktree.id, mode: 'content' });

    // The repository pass owns vanish and relink handling: it observed the parent too.
    expect(log.vanished).toEqual([worktree.id]);
    expect(log.observations).toContain(repository.id);
  });

  it('serializes scans on one lane — the second observation starts after the first lands', async () => {
    const first = await standaloneRecord('ws-first');
    const second = await standaloneRecord('ws-second');
    const { landing } = fakeLanding([first, second]);

    const started: string[] = [];
    let releaseFirst = () => {};
    const scanner = new RegistryScanner(landing, {
      git: createRegistryGitContext(),
      observe: {
        full: async (workspacePath) => {
          started.push(workspacePath);
          if (workspacePath === first.path) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return null;
        },
        refs: async () => null,
      },
    });

    const firstScan = scanner.scanRecord(first.id);
    const secondScan = scanner.scanRecord(second.id);
    await new Promise((resolve) => setTimeout(resolve, 25));
    // The lane holds the second scan back while the first observation is wedged.
    expect(started).toEqual([first.path]);

    releaseFirst();
    await Promise.all([firstScan, secondScan]);
    expect(started).toEqual([first.path, second.path]);
  });

  it('defers a scheduler request while its repository has work queued or in flight', async () => {
    const target = await standaloneRecord('ws-busy');
    const { landing, log } = fakeLanding([target]);
    const git = createRegistryGitContext();
    const scanner = new RegistryScanner(landing, {
      git,
      observe: { full: async () => null, refs: async () => null },
    });

    let releaseHold = () => {};
    const hold = git.schedule.withRepoHold(target.path, async () => {
      await new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
    });

    const scanning = scanner.executeScanRequest({ kind: 'workspace', id: target.id, mode: 'full' });
    await new Promise((resolve) => setTimeout(resolve, 25));
    // The idle gate holds the scan while the repository's hold is live.
    expect(log.observations).toEqual([]);

    releaseHold();
    await hold;
    await scanning;
    expect(log.observations).toEqual([target.id]);
  });

  it('hands one stable untracked cache per record and drops it on evict', () => {
    const { landing } = fakeLanding([]);
    const scanner = new RegistryScanner(landing, { git: createRegistryGitContext() });

    const cache = scanner.untrackedCacheFor('ws-1');
    expect(scanner.untrackedCacheFor('ws-1')).toBe(cache);
    scanner.evict('ws-1');
    expect(scanner.untrackedCacheFor('ws-1')).not.toBe(cache);
  });

  it('lands nothing when the observation fails — the positive-assertion invariant', async () => {
    const target = await standaloneRecord('ws-fails');
    const { landing, log } = fakeLanding([target]);
    const scanner = new RegistryScanner(landing, {
      git: createRegistryGitContext(),
      observe: {
        full: async () => {
          throw new Error('git exploded');
        },
        refs: async () => null,
      },
    });

    await expect(scanner.scanRecord(target.id)).rejects.toThrow('git exploded');
    expect(log.observations).toEqual([]);
    expect(log.vanished).toEqual([]);
    expect(log.refreshed).toEqual([]);
  });
});

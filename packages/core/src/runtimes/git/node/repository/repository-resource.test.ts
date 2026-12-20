import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { promisify } from 'node:util';
import { err, ok } from '@emdash/shared';
import { KeyedMutex } from '@emdash/shared/concurrency';
import { deferred } from '@emdash/shared/testing';
import type { LiveUpdate } from '@emdash/wire/rpc';
import { snapshot } from '@emdash/wire/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitRefsStateSchema, type GitRefsState } from '#runtimes/git/api';
import type { GitAllocationGraph } from '#runtimes/git/node/allocation/allocation-graph';
import type { RepositoryIdentity } from '#runtimes/git/node/allocation/identity';
import { GitRuntime } from '#runtimes/git/node/git-runtime';
import { hostPath } from '#runtimes/git/node/testing/paths';
import type { IWatchService } from '#services/fs-watch/api';
import { GitRepository } from './git-repository';
import { RepositoryResource } from './repository-resource';
import { GitRepositoryRuntime } from './repository-runtime';

const execFileAsync = promisify(execFile);

const identity = {
  repositoryId: 'repo',
  objectStoreId: 'objects',
  gitCommonDir: '/repo/.git',
  objectStoreDir: '/repo/.git/objects',
} as RepositoryIdentity;

function createWatcher() {
  return {
    watch: () => ({ ready: async () => ok(undefined), release: async () => {} }),
  } as never;
}

async function createResource(commands: Partial<GitRepository>) {
  return RepositoryResource.create({
    identity,
    commands: commands as GitRepository,
    watcher: createWatcher(),
    objectStoreMutex: new KeyedMutex(),
  });
}

function mutationContext(
  input: { name: string; url?: string } = {
    name: 'origin',
    url: 'https://example.com/repo.git',
  }
) {
  return {
    key: { repository: '/repo' },
    input,
    mutationId: 'mutation-1',
    observed: async (_name: string, revision: Promise<unknown>) => {
      await revision;
    },
  } as never;
}

describe('RepositoryResource remote mutations', () => {
  afterEach(() => vi.useRealTimers());

  it('returns success when adding and refreshing the remote both succeed', async () => {
    const commands = {
      addRemote: vi.fn(async () => ok(undefined)),
      getRemotes: vi.fn(async () => ({
        remotes: [{ name: 'origin', url: 'https://example.com/repo.git' }],
      })),
    };
    const resource = await createResource(commands);

    await expect(resource.addRemote(mutationContext())).resolves.toEqual(
      ok({ remoteAdded: true, remoteListRefreshed: true })
    );
    await resource.dispose();
  });

  it('returns an error without refreshing when git remote add fails', async () => {
    const commands = {
      addRemote: vi.fn(async () => err({ type: 'git_error' as const, message: 'already exists' })),
      getRemotes: vi.fn(async () => ({ remotes: [] })),
    };
    const resource = await createResource(commands);

    await expect(resource.addRemote(mutationContext())).resolves.toEqual(
      err({ type: 'git_error', message: 'already exists' })
    );
    expect(commands.getRemotes).not.toHaveBeenCalled();
    await resource.dispose();
  });

  it('stops waiting after 5s when the remote list refresh hangs after add, and catches up when git answers', async () => {
    vi.useFakeTimers();
    let resolveRemotes!: (value: { remotes: { name: string; url: string }[] }) => void;
    const commands = {
      addRemote: vi.fn(async () => ok(undefined)),
      getRemotes: vi.fn(
        () =>
          new Promise<{ remotes: { name: string; url: string }[] }>((resolve) => {
            resolveRemotes = resolve;
          })
      ),
    };
    const resource = await createResource(commands);

    const adding = resource.addRemote(mutationContext());
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(adding).resolves.toMatchObject({
      success: true,
      data: {
        remoteAdded: true,
        remoteListRefreshed: false,
        refreshError: expect.stringContaining('Timed out'),
      },
    });

    // The underlying read is not aborted: when git answers later, the live list catches up.
    resolveRemotes({ remotes: [{ name: 'origin', url: 'https://example.com/repo.git' }] });
    await vi.waitFor(() =>
      expect(snapshot(resource.state('remotes')).value).toEqual({
        remotes: [{ name: 'origin', url: 'https://example.com/repo.git' }],
      })
    );
    await resource.dispose();
  });

  it('treats removeRemote as successful when the post-remove remote list refresh hangs', async () => {
    vi.useFakeTimers();
    let resolveRemotes!: (value: { remotes: [] }) => void;
    const commands = {
      removeRemote: vi.fn(async () => ok(undefined)),
      getRemotes: vi.fn(
        () =>
          new Promise<{ remotes: [] }>((resolve) => {
            resolveRemotes = resolve;
          })
      ),
    };
    const resource = await createResource(commands);

    const removing = resource.removeRemote(mutationContext({ name: 'origin' }));
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(removing).resolves.toEqual(ok(undefined));

    resolveRemotes({ remotes: [] });
    await vi.waitFor(() =>
      expect(snapshot(resource.state('remotes')).value).toEqual({ remotes: [] })
    );
    await resource.dispose();
  });

  it('lets a slow remote list read (over 5s) finish without aborting or losing remotes', async () => {
    vi.useFakeTimers();
    const commands = {
      getRemotes: vi.fn(
        () =>
          new Promise<{ remotes: { name: string; url: string }[] }>((resolve) => {
            setTimeout(
              () =>
                resolve({
                  remotes: [{ name: 'origin', url: 'https://example.com/repo.git' }],
                }),
              8_000
            );
          })
      ),
    };
    const resource = await createResource(commands);

    const reading = resource.state('remotes').refresh();
    await vi.advanceTimersByTimeAsync(8_000);
    await reading;

    expect(snapshot(resource.state('remotes')).value).toEqual({
      remotes: [{ name: 'origin', url: 'https://example.com/repo.git' }],
    });
    await resource.dispose();
  });
});

function createNoopWatchService(): IWatchService {
  return {
    watch: () => ({ ready: async () => ok(undefined), release: async () => {} }),
    dispose: async () => {},
  };
}

describe('GitRepositoryRuntime refs publication', () => {
  afterEach(() => vi.useRealTimers());

  it('skips publishing unchanged refs after a real no-op fetch and publishes real remote updates', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-refs-noop-fetch-'));
    const bare = path.join(root, 'remote.git');
    const seed = path.join(root, 'seed');
    const work = path.join(root, 'work');
    const runtime = new GitRuntime({ watcher: createNoopWatchService() });

    try {
      await execFileAsync('git', ['init', '--bare', '-b', 'main', bare]);
      await execFileAsync('git', ['init', '-b', 'main', seed]);
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: seed });
      await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: seed });
      await writeFile(path.join(seed, 'file.txt'), 'v1\n', 'utf8');
      await execFileAsync('git', ['add', 'file.txt'], { cwd: seed });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: seed });
      await execFileAsync('git', ['remote', 'add', 'origin', bare], { cwd: seed });
      await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: seed });
      await execFileAsync('git', ['clone', bare, work]);
      const realWork = await realpath(work);
      const localMainBefore = (
        await execFileAsync('git', ['rev-parse', 'refs/heads/main'], { cwd: realWork })
      ).stdout.trim();

      const getRefsSpy = vi.spyOn(GitRepository.prototype, 'getRefs');
      const selector = { repository: hostPath(realWork) };
      const lease = runtime.repository.model.acquireState(selector, 'refs');
      const source = await lease.ready();
      const updates: LiveUpdate[] = [];
      const unsubscribe = await source.subscribe((update) => updates.push(update));

      try {
        const callsBeforeNoop = getRefsSpy.mock.calls.length;
        expect(
          await runtime.repository.fetch(
            { ...selector, remote: 'origin' },
            { jobId: 'fetch-noop-1', signal: new AbortController().signal, progress: () => {} }
          )
        ).toEqual(ok(undefined));
        await vi.waitFor(
          () => expect(getRefsSpy.mock.calls.length).toBeGreaterThan(callsBeforeNoop),
          { timeout: 5_000 }
        );
        await Promise.all(getRefsSpy.mock.results.map((result) => result.value));
        await turn();
        expect(updates).toHaveLength(0);

        await writeFile(path.join(seed, 'file.txt'), 'v2\n', 'utf8');
        await execFileAsync('git', ['commit', '-am', 'upstream update'], { cwd: seed });
        await execFileAsync('git', ['push', 'origin', 'main'], { cwd: seed });
        const upstreamOid = (
          await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: seed })
        ).stdout.trim();

        expect(
          await runtime.repository.fetch(
            { ...selector, remote: 'origin' },
            { jobId: 'fetch-changed', signal: new AbortController().signal, progress: () => {} }
          )
        ).toEqual(ok(undefined));
        await vi.waitFor(() => expect(updates).toHaveLength(1), { timeout: 5_000 });
        expect(updates[0]?.delta).toHaveLength(1);
        const afterChanged = (await source.snapshot()).data as GitRefsState;
        expect(afterChanged.branches).toContainEqual(
          expect.objectContaining({
            type: 'remote',
            ref: 'refs/remotes/origin/main',
            oid: upstreamOid,
          })
        );
        expect(afterChanged.branches).toContainEqual(
          expect.objectContaining({
            type: 'local',
            ref: 'refs/heads/main',
            oid: localMainBefore,
          })
        );

        const callsBeforeNoop2 = getRefsSpy.mock.calls.length;
        expect(
          await runtime.repository.fetch(
            { ...selector, remote: 'origin' },
            { jobId: 'fetch-noop-2', signal: new AbortController().signal, progress: () => {} }
          )
        ).toEqual(ok(undefined));
        await vi.waitFor(
          () => expect(getRefsSpy.mock.calls.length).toBeGreaterThan(callsBeforeNoop2),
          { timeout: 5_000 }
        );
        await Promise.all(getRefsSpy.mock.results.map((result) => result.value));
        await turn();
        expect(updates).toHaveLength(1);
      } finally {
        getRefsSpy.mockRestore();
        unsubscribe();
        await lease.release();
      }
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps overlapping subscribers waiting while a stale refs refresh is in flight', async () => {
    vi.useFakeTimers();
    const makeRefs = (hex: string) =>
      gitRefsStateSchema.parse({
        branches: [{ type: 'local', ref: 'refs/heads/main', oid: hex.repeat(40) }],
        tags: [],
        remoteHeads: [],
      });
    const refreshStarted = deferred();
    const refreshGate = deferred<GitRefsState>();
    let reads = 0;
    const resource = await createResource({
      getRefs: vi.fn(async () => {
        if (++reads === 1) return makeRefs('a');
        refreshStarted.resolve();
        return refreshGate.promise;
      }),
    });
    const runtime = new GitRepositoryRuntime({
      acquireRepository: () => ({ ready: async () => resource, release: async () => {} }),
    } as unknown as GitAllocationGraph);
    const key = { repository: hostPath('/repo') };

    const leaseA = runtime.model.acquireState(key, 'refs');
    await vi.advanceTimersByTimeAsync(100);
    const sourceA = await leaseA.ready();
    const updatesA: LiveUpdate[] = [];
    const offA = await sourceA.subscribe((update) => updatesA.push(update));

    try {
      resource.invalidate('refs');
      await vi.advanceTimersByTimeAsync(100);
      await refreshStarted.promise;
      expect(snapshot(resource.state('refs')).status).toBe('stale');

      const leaseB = runtime.model.acquireState(key, 'refs');
      let resolvedEarly = false;
      const readyB = leaseB.ready().then((source) => {
        resolvedEarly = true;
        return source;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(resolvedEarly).toBe(false);

      const updated = makeRefs('b');
      refreshGate.resolve(updated);
      const sourceB = await readyB;
      expect((await sourceB.snapshot()).data).toEqual(updated);
      expect(updatesA).toHaveLength(1);
      await leaseB.release();
    } finally {
      offA();
      await leaseA.release();
      await runtime.dispose();
      await resource.dispose();
    }
  });
});

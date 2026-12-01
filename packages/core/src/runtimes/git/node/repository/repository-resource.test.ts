import { err, ok } from '@emdash/shared';
import { KeyedMutex } from '@emdash/shared/concurrency';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RepositoryIdentity } from '#runtimes/git/node/allocation/identity';
import type { GitRepository } from './git-repository';
import { RepositoryResource } from './repository-resource';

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

function mutationContext(signal = new AbortController().signal) {
  return {
    key: { repository: '/repo' },
    input: { name: 'origin', url: 'https://example.com/repo.git' },
    mutationId: 'mutation-1',
    signal,
    observed: async () => {},
  } as never;
}

describe('RepositoryResource.addRemote', () => {
  afterEach(() => vi.useRealTimers());

  it('returns success when adding and refreshing the remote both succeed', async () => {
    const commands = {
      addRemote: vi.fn(async () => ok(undefined)),
      getRemotes: vi.fn(async () => ({ remotes: [] })),
    };
    const resource = await createResource(commands);

    await expect(resource.addRemote(mutationContext())).resolves.toEqual({
      success: true,
      data: { remoteAdded: true, remoteListRefreshed: true },
    });
    expect(commands.getRemotes).toHaveBeenCalledOnce();
    await resource.dispose();
  });

  it('returns the git error when adding the remote fails', async () => {
    const commands = {
      addRemote: vi.fn(async () => err({ type: 'git_error' as const, message: 'already exists' })),
      getRemotes: vi.fn(async () => ({ remotes: [] })),
    };
    const resource = await createResource(commands);

    await expect(resource.addRemote(mutationContext())).resolves.toMatchObject({
      success: false,
      error: { message: 'already exists' },
    });
    expect(commands.getRemotes).not.toHaveBeenCalled();
    await resource.dispose();
  });

  it('reports an added remote when the remote-list query times out and aborts it', async () => {
    vi.useFakeTimers();
    let querySignal: AbortSignal | undefined;
    const commands = {
      addRemote: vi.fn(async () => ok(undefined)),
      getRemotes: vi.fn(
        (_signal?: AbortSignal) =>
          new Promise<{ remotes: [] }>((_resolve, reject) => {
            querySignal = _signal;
            _signal?.addEventListener('abort', () => reject(_signal.reason), { once: true });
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
        refreshError: expect.stringContaining('timed out'),
      },
    });
    expect(querySignal?.aborted).toBe(true);
    await resource.dispose();
  });

  it('passes mutation cancellation through to the remote-list query', async () => {
    let querySignal: AbortSignal | undefined;
    const commands = {
      addRemote: vi.fn(async () => ok(undefined)),
      getRemotes: vi.fn(
        (_signal?: AbortSignal) =>
          new Promise<{ remotes: [] }>((_resolve, reject) => {
            querySignal = _signal;
            _signal?.addEventListener('abort', () => reject(_signal.reason), { once: true });
          })
      ),
    };
    const resource = await createResource(commands);
    const controller = new AbortController();
    const adding = resource.addRemote(mutationContext(controller.signal));

    await vi.waitFor(() => expect(querySignal).toBeDefined());
    controller.abort(new Error('caller cancelled'));
    await expect(adding).resolves.toMatchObject({
      success: true,
      data: {
        remoteAdded: true,
        remoteListRefreshed: false,
        refreshError: 'caller cancelled',
      },
    });
    expect(querySignal?.aborted).toBe(true);
    await resource.dispose();
  });

  it('bounds a hanging background remotes read so it cannot wedge later operations or dispose', async () => {
    vi.useFakeTimers();
    let backgroundSignal: AbortSignal | undefined;
    const commands = {
      addRemote: vi.fn(async () => ok(undefined)),
      getRemotes: vi.fn(
        (signal?: AbortSignal) =>
          new Promise<{ remotes: [] }>((_resolve, reject) => {
            backgroundSignal = signal;
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
      ),
    };
    const resource = await createResource(commands);

    // Trigger an unbounded background refresh (as a file watcher would) without a caller signal.
    const backgroundRefresh = resource.state('remotes').refresh();
    backgroundRefresh.catch(() => {});

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(backgroundRefresh).rejects.toThrow(/timed out/i);
    expect(backgroundSignal?.aborted).toBe(true);
    await resource.dispose();
  });
});

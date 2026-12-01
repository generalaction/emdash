import { err, ok } from '@emdash/shared';
import { KeyedMutex } from '@emdash/shared/concurrency';
import { snapshot } from '@emdash/wire/state';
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

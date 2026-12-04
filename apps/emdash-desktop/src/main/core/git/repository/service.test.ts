import type * as WireState from '@emdash/wire/state';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GitRepositoryService } from './service';

const mocks = vi.hoisted(() => ({
  dispose: vi.fn(),
  remote: vi.fn(),
}));

vi.mock('@emdash/wire/state', async (importOriginal) => ({
  ...(await importOriginal<typeof WireState>()),
  remote: mocks.remote,
}));

describe('GitRepositoryService', () => {
  beforeEach(() => {
    mocks.dispose.mockReset();
    mocks.remote.mockReset();
    mocks.remote.mockReturnValue(() => ({
      states: {
        remotes: {
          __stateNode: {
            observe(listener: (snapshot: unknown) => void) {
              listener({
                status: 'ready',
                value: { remotes: [{ name: 'origin', url: 'git@example' }] },
              });
              return mocks.dispose;
            },
          },
        },
      },
    }));
  });

  it('subscribes to remote state and disposes the observation scope', async () => {
    const service = new GitRepositoryService(
      { repository: { model: { state: vi.fn() } } } as never,
      { repository: { root: { kind: 'posix' }, segments: ['plain-folder'] } } as never,
      vi.fn()
    );
    const cb = vi.fn();

    const unsubscribe = service.subscribeRemotes(cb);

    expect(cb).toHaveBeenCalledWith({ remotes: [{ name: 'origin', url: 'git@example' }] });

    unsubscribe();

    await vi.waitFor(() => expect(mocks.dispose).toHaveBeenCalled());
  });

  it('lists live remote names from the repository model', async () => {
    const service = new GitRepositoryService(
      {
        repository: {
          model: {
            state: () => ({
              snapshot: async () => ({
                data: {
                  remotes: [
                    { name: 'origin', url: 'git@example' },
                    { name: 'fork', url: 'git@example' },
                  ],
                },
              }),
            }),
          },
        },
      } as never,
      { repository: { root: { kind: 'posix' }, segments: ['plain-folder'] } } as never,
      vi.fn()
    );
    await expect(service.listRemoteNames()).resolves.toEqual(['origin', 'fork']);
  });

  // The selected remote URL, from which the project's PR and issue repository is
  // resolved, is the base remote's, not the first remote's.
  describe('getRemoteState', () => {
    function serviceWith(remotes: Array<{ name: string; url: string }>, baseRemote: string | null) {
      return new GitRepositoryService(
        {
          repository: {
            model: { state: () => ({ snapshot: async () => ({ data: { remotes } }) }) },
          },
        } as never,
        { repository: { root: { kind: 'posix' }, segments: ['repo'] } } as never,
        async () => ({ baseRemote: { value: baseRemote } }) as never
      );
    }

    it("returns the base remote's URL, not the first remote's", async () => {
      const service = serviceWith(
        [
          { name: 'origin', url: 'git@github.com:me/fork.git' },
          { name: 'upstream', url: 'git@github.com:org/repo.git' },
        ],
        'upstream'
      );
      await expect(service.getRemoteState()).resolves.toEqual({
        hasRemote: true,
        selectedRemoteUrl: 'git@github.com:org/repo.git',
      });
    });

    it('reports no remote for a repository without remotes', async () => {
      await expect(serviceWith([], null).getRemoteState()).resolves.toEqual({
        hasRemote: false,
        selectedRemoteUrl: null,
      });
    });
  });
});

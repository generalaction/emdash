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

  it('reports a stale push pin only when the live remote list lacks it', async () => {
    const state = vi.fn(() => ({
      snapshot: async () => ({ data: { remotes: [{ name: 'origin', url: 'git@example' }] } }),
    }));
    const staleEffective = {
      pushRemote: { value: null, provenance: { kind: 'broken-setting', staleValue: 'fork' } },
    };
    const service = new GitRepositoryService(
      { repository: { model: { state } } } as never,
      { repository: { root: { kind: 'posix' }, segments: ['plain-folder'] } } as never,
      (async () => staleEffective) as never
    );
    await expect(service.getStalePushRemote()).resolves.toBe('fork');

    const listedService = new GitRepositoryService(
      {
        repository: {
          model: {
            state: () => ({
              snapshot: async () => ({
                data: { remotes: [{ name: 'fork', url: 'git@example' }] },
              }),
            }),
          },
        },
      } as never,
      { repository: { root: { kind: 'posix' }, segments: ['plain-folder'] } } as never,
      (async () => staleEffective) as never
    );
    await expect(listedService.getStalePushRemote()).resolves.toBeNull();

    const failingService = new GitRepositoryService(
      {
        repository: {
          model: {
            state: () => ({
              snapshot: async () => {
                throw new Error('not loaded');
              },
            }),
          },
        },
      } as never,
      { repository: { root: { kind: 'posix' }, segments: ['plain-folder'] } } as never,
      (async () => staleEffective) as never
    );
    await expect(failingService.getStalePushRemote()).resolves.toBeNull();
  });
});

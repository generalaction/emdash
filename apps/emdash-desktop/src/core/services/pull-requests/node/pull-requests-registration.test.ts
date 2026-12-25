import { err, ok } from '@emdash/shared';
import { log } from '@emdash/shared/logger';
import { createManualClock, deferred } from '@emdash/shared/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PullRequestsRuntimeClient } from '@core/services/pull-requests/api';
import {
  projectMayUseProvider,
  PullRequestsRegistration,
  type ProjectHostReadiness,
} from './pull-requests-registration';

const mocks = vi.hoisted(() => ({
  projects: new Map<
    string,
    { remoteUrls: string[]; subscribeRemotes?: (handler: () => void) => () => void }
  >(),
  resolveAuth: vi.fn(),
  workerReady: new Set<() => void>(),
  resume: new Set<() => void>(),
}));

vi.mock('@emdash/shared/logger', () => ({
  log: { warn: vi.fn() },
}));

function createClient() {
  return {
    registerRepository: vi.fn(async (_input: { repositoryUrl: string }) => ok()),
    unregisterRepository: vi.fn(async (_input: { repositoryUrl: string }) => ok()),
    releaseRepository: vi.fn(async () => ok()),
    refreshRepository: vi.fn(async () => ok()),
  };
}

function createRegistration(
  client: ReturnType<typeof createClient>,
  overrides: Partial<ConstructorParameters<typeof PullRequestsRegistration>[0]> = {}
) {
  return new PullRequestsRegistration({
    getClient: async () => client as unknown as PullRequestsRuntimeClient,
    onProjectOpened: vi.fn(() => () => {}),
    onProjectClosed: vi.fn(() => () => {}),
    onResume: (handler) => {
      mocks.resume.add(handler);
      return () => {
        mocks.resume.delete(handler);
      };
    },
    onWorkerReady: (handler) => {
      mocks.workerReady.add(handler);
      return () => {
        mocks.workerReady.delete(handler);
      };
    },
    subscribeToProjectRemotes: (projectId, handler) => {
      const project = mocks.projects.get(projectId);
      return project?.subscribeRemotes?.(handler);
    },
    resolveProjectRepositoryUrls: async (projectId) =>
      mocks.projects.get(projectId)?.remoteUrls ?? [],
    resolveProjectAuthContext: mocks.resolveAuth,
    ...overrides,
  });
}

function hostReadiness(initiallyReady: boolean, key = 'host-1') {
  let ready = initiallyReady;
  const handlers = new Set<() => void>();
  const readiness: ProjectHostReadiness = {
    key,
    ready: () => ready,
    onReady: (handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };
  return {
    readiness,
    set(value: boolean) {
      ready = value;
      if (value) for (const handler of [...handlers]) handler();
    },
    get subscribers() {
      return handlers.size;
    },
  };
}

describe('PullRequestsRegistration', () => {
  beforeEach(() => {
    mocks.projects.clear();
    mocks.workerReady.clear();
    mocks.resume.clear();
    mocks.resolveAuth.mockReset();
    mocks.resolveAuth.mockResolvedValue(ok({ accountId: 'account-1' }));
  });

  describe('while the project host is unavailable', () => {
    beforeEach(() => {
      vi.mocked(log.warn).mockClear();
    });

    it('defers refreshes and resumes once, with jitter and one warning, when it returns', async () => {
      const repositoryUrl = 'https://github.com/acme/remote';
      const resolve = vi.fn(async () => [repositoryUrl]);
      const host = hostReadiness(false);
      const clock = createManualClock();
      const client = createClient();
      const registration = createRegistration(client, {
        resolveProjectRepositoryUrls: resolve,
        hostReadiness: () => host.readiness,
        clock,
        random: () => 0.5,
      });

      for (let i = 0; i < 5; i += 1) await registration.refreshProject('project-1');
      expect(resolve).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();

      host.set(true);
      await clock.advanceBy(999);
      expect(resolve).not.toHaveBeenCalled();
      await clock.advanceBy(1);
      await vi.waitFor(() => expect(client.registerRepository).toHaveBeenCalledOnce(), {
        timeout: 10_000,
      });
      expect(resolve).toHaveBeenCalledOnce();
      expect(log.warn).toHaveBeenCalledOnce();
      expect(log.warn).toHaveBeenCalledWith(
        'PullRequestsRegistration: deferred remote refreshes while the host was unavailable',
        expect.objectContaining({ projectId: 'project-1', deferred: 5 })
      );
      expect(host.subscribers).toBe(0);
    });

    it('keeps registrations when the host drops while remotes are resolving', async () => {
      const repositoryUrl = 'https://github.com/acme/remote';
      const host = hostReadiness(true);
      let failing = false;
      const client = createClient();
      const registration = createRegistration(client, {
        resolveProjectRepositoryUrls: async () => {
          if (failing) {
            host.set(false);
            throw new Error('Wire transport disconnected');
          }
          return [repositoryUrl];
        },
        hostReadiness: () => host.readiness,
        clock: createManualClock(),
      });
      await registration.refreshProject('project-1');
      failing = true;
      await registration.refreshProject('project-1');

      expect(client.releaseRepository).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
      registration.dispose();
      expect(host.subscribers).toBe(0);
    });

    it('waits for the new host when the project moves host while a refresh is deferred', async () => {
      const oldHost = hostReadiness(false, 'host-old');
      const newHost = hostReadiness(false, 'host-new');
      let current = oldHost;
      const resolve = vi.fn(async () => ['https://github.com/acme/remote']);
      const clock = createManualClock();
      const client = createClient();
      const registration = createRegistration(client, {
        resolveProjectRepositoryUrls: resolve,
        hostReadiness: () => current.readiness,
        clock,
        random: () => 0,
      });
      await registration.refreshProject('project-1');
      expect(oldHost.subscribers).toBe(1);

      current = newHost;
      await registration.refreshProject('project-1');
      // The old host's readiness no longer holds the project.
      expect(oldHost.subscribers).toBe(0);
      expect(newHost.subscribers).toBe(1);
      oldHost.set(true);
      await clock.advanceBy(2_000);
      expect(resolve).not.toHaveBeenCalled();

      newHost.set(true);
      await clock.advanceBy(0);
      await vi.waitFor(() => expect(client.registerRepository).toHaveBeenCalledOnce(), {
        timeout: 10_000,
      });
      expect(log.warn).toHaveBeenCalledWith(
        'PullRequestsRegistration: deferred remote refreshes while the host was unavailable',
        expect.objectContaining({ projectId: 'project-1', deferred: 2 })
      );
      expect(newHost.subscribers).toBe(0);
    });

    it('stops waiting on a removed host', async () => {
      const host = hostReadiness(false, 'host-removed');
      let attachedToRemote = true;
      const invalidated = new Set<(key: string) => void>();
      const resolve = vi.fn(async () => ['https://github.com/acme/remote']);
      const client = createClient();
      const registration = createRegistration(client, {
        resolveProjectRepositoryUrls: resolve,
        hostReadiness: () => (attachedToRemote ? host.readiness : undefined),
        onHostInvalidated: (handler) => {
          invalidated.add(handler);
          return () => invalidated.delete(handler);
        },
        clock: createManualClock(),
      });
      registration.initialize();
      await registration.refreshProject('project-1');
      expect(host.subscribers).toBe(1);

      // The machine is removed: the project no longer resolves to that remote Host.
      attachedToRemote = false;
      for (const handler of invalidated) handler('host-removed');
      expect(host.subscribers).toBe(0);
      // Nothing to refresh against; the project's next open or remote change does that.
      await Promise.resolve();
      expect(resolve).not.toHaveBeenCalled();
      expect(client.releaseRepository).not.toHaveBeenCalled();

      // An invalidation of another host leaves episodes alone.
      attachedToRemote = true;
      await registration.refreshProject('project-1');
      for (const handler of invalidated) handler('host-other');
      expect(host.subscribers).toBe(1);
      registration.dispose();
      expect(invalidated.size).toBe(0);
    });

    it('re-evaluates a deferred refresh when its host identity is replaced', async () => {
      const replaced = hostReadiness(true, 'host-1');
      const invalidated = new Set<(key: string) => void>();
      let current = hostReadiness(false, 'host-1');
      const resolve = vi.fn(async () => ['https://github.com/acme/remote']);
      const client = createClient();
      const registration = createRegistration(client, {
        resolveProjectRepositoryUrls: resolve,
        hostReadiness: () => current.readiness,
        onHostInvalidated: (handler) => {
          invalidated.add(handler);
          return () => invalidated.delete(handler);
        },
        clock: createManualClock(),
      });
      registration.initialize();
      await registration.refreshProject('project-1');
      const old = current;
      // Same machine id, new identity that is already ready.
      current = replaced;
      for (const handler of invalidated) handler('host-1');
      expect(old.subscribers).toBe(0);
      await vi.waitFor(() => expect(client.registerRepository).toHaveBeenCalledOnce(), {
        timeout: 10_000,
      });
      registration.dispose();
    });

    it('needs no deferral when the host drops after remotes resolve', async () => {
      // Registration goes to the local pull-request worker, not to the Host: once remotes are
      // resolved, a Host outage cannot fail it.
      const repositoryUrl = 'https://github.com/acme/remote';
      const host = hostReadiness(true);
      const client = createClient();
      const registration = createRegistration(client, {
        resolveProjectRepositoryUrls: async () => {
          queueMicrotask(() => host.set(false));
          return [repositoryUrl];
        },
        getClient: async () => {
          await Promise.resolve();
          expect(host.readiness.ready()).toBe(false);
          return client as unknown as PullRequestsRuntimeClient;
        },
        hostReadiness: () => host.readiness,
        clock: createManualClock(),
      });
      registration.initialize();
      await registration.refreshProject('project-1');

      expect(client.registerRepository).toHaveBeenCalledWith({ repositoryUrl });
      expect(host.subscribers).toBe(0);
      expect(log.warn).not.toHaveBeenCalled();
      // A worker restart replays the registration, still without needing the Host.
      client.registerRepository.mockClear();
      for (const handler of mocks.workerReady) handler();
      await vi.waitFor(
        () => expect(client.registerRepository).toHaveBeenCalledWith({ repositoryUrl }),
        { timeout: 10_000 }
      );
      registration.dispose();
    });

    it('still warns about failures while the host is ready', async () => {
      const registration = createRegistration(createClient(), {
        resolveProjectRepositoryUrls: async () => {
          throw new Error('git failed');
        },
        hostReadiness: () => hostReadiness(true).readiness,
      });
      await registration.refreshProject('project-1');
      expect(log.warn).toHaveBeenCalledWith(
        'PullRequestsRegistration: failed to resolve project remotes',
        expect.objectContaining({ projectId: 'project-1' })
      );
    });
  });

  it('registers repositories without an account binding', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    mocks.projects.set('project-1', { remoteUrls: [repositoryUrl], subscribeRemotes: vi.fn() });
    const client = createClient();
    const registration = createRegistration(client);

    await registration.onProjectOpened('project-1');

    expect(client.registerRepository).toHaveBeenCalledWith({ repositoryUrl });
    expect(mocks.resolveAuth).not.toHaveBeenCalled();
  });

  it('catches worker failures when a project opens', async () => {
    mocks.projects.set('project-1', { remoteUrls: ['https://github.com/acme/repo'] });
    const client = createClient();
    let opened!: (projectId: string) => void;
    const registration = createRegistration(client, {
      getClient: async () => {
        throw new Error('worker unavailable');
      },
      onProjectOpened: (handler) => {
        opened = handler;
        return () => {};
      },
    });
    registration.initialize();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      opened('project-1');
      await vi.waitFor(() =>
        expect(log.warn).toHaveBeenCalledWith(
          'PullRequestsRegistration: failed to handle project open',
          expect.objectContaining({ projectId: 'project-1', error: 'Error: worker unavailable' })
        )
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      registration.dispose();
    }
  });

  it('keeps repositories registered after one failed remotes read and retries later', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    const clock = createManualClock();
    const client = createClient();
    let fail = true;
    const resolve = vi.fn(async () => {
      if (fail) throw new Error('git unavailable');
      return [repositoryUrl];
    });
    const registration = createRegistration(client, {
      resolveProjectRepositoryUrls: resolve,
      clock,
    });
    await registration.onProjectOpened('project-1');
    expect(client.unregisterRepository).not.toHaveBeenCalled();
    expect(client.releaseRepository).not.toHaveBeenCalled();

    fail = false;
    await clock.advanceBy(1_000);
    await vi.waitFor(() =>
      expect(client.registerRepository).toHaveBeenCalledWith({ repositoryUrl })
    );
    expect(resolve).toHaveBeenCalledTimes(2);
    registration.dispose();
  });

  it('does not let a stale remotes read cancel the current retry', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    const clock = createManualClock();
    const client = createClient();
    const firstRead = deferred<string[]>();
    const secondRead = deferred<string[]>();
    let reads = 0;
    const resolve = vi.fn(async () => {
      reads += 1;
      if (reads === 1) return [repositoryUrl];
      if (reads === 2) return firstRead.promise;
      if (reads === 3) return secondRead.promise;
      return [repositoryUrl];
    });
    const registration = createRegistration(client, {
      resolveProjectRepositoryUrls: resolve,
      clock,
    });
    await registration.onProjectOpened('project-1');

    const stale = registration.refreshProject('project-1');
    await Promise.resolve();
    const current = registration.refreshProject('project-1');
    await Promise.resolve();
    secondRead.reject(new Error('current read failed'));
    await current;
    firstRead.resolve([repositoryUrl]);
    await stale;

    await clock.advanceBy(999);
    expect(resolve).toHaveBeenCalledTimes(3);
    await clock.advanceBy(1);
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(4));
    registration.dispose();
  });

  it('uses capped backoff and one warning for repeated remotes failures', async () => {
    vi.mocked(log.warn).mockClear();
    const clock = createManualClock();
    const resolve = vi.fn(async () => {
      throw new Error('git unavailable');
    });
    const registration = createRegistration(createClient(), {
      resolveProjectRepositoryUrls: resolve,
      clock,
    });
    await registration.onProjectOpened('project-1');
    expect(resolve).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledOnce();

    await clock.advanceBy(60_000);

    expect(resolve.mock.calls.length).toBeLessThanOrEqual(6);
    expect(log.warn).toHaveBeenCalledOnce();
    registration.dispose();
  });

  it('resets failed remotes backoff after a successful read', async () => {
    const clock = createManualClock();
    let fail = true;
    const resolve = vi.fn(async () => {
      if (fail) throw new Error('git unavailable');
      return ['https://github.com/acme/repo'];
    });
    const registration = createRegistration(createClient(), {
      resolveProjectRepositoryUrls: resolve,
      clock,
    });

    await registration.onProjectOpened('project-1');
    expect(resolve).toHaveBeenCalledOnce();

    fail = false;
    await clock.advanceBy(1_000);
    expect(resolve).toHaveBeenCalledTimes(2);

    fail = true;
    await registration.refreshProject('project-1');
    expect(resolve).toHaveBeenCalledTimes(3);
    await clock.advanceBy(999);
    expect(resolve).toHaveBeenCalledTimes(3);
    await clock.advanceBy(1);
    expect(resolve).toHaveBeenCalledTimes(4);
    registration.dispose();
  });

  it('cancels a failed remotes retry when the project closes', async () => {
    const clock = createManualClock();
    const resolve = vi.fn(async () => {
      throw new Error('git unavailable');
    });
    const registration = createRegistration(createClient(), {
      resolveProjectRepositoryUrls: resolve,
      clock,
    });

    await registration.onProjectOpened('project-1');
    await registration.onProjectClosed('project-1');
    await clock.advanceBy(60_000);
    expect(resolve).toHaveBeenCalledOnce();
    registration.dispose();
  });

  it('cancels failed remotes retries when disposed', async () => {
    const clock = createManualClock();
    const resolve = vi.fn(async () => {
      throw new Error('git unavailable');
    });
    const registration = createRegistration(createClient(), {
      resolveProjectRepositoryUrls: resolve,
      clock,
    });

    await registration.onProjectOpened('project-1');
    registration.dispose();
    await clock.advanceBy(60_000);
    expect(resolve).toHaveBeenCalledOnce();
  });

  it('replays only current shared repository interest after every worker restart', async () => {
    const shared = 'https://github.com/acme/shared';
    const closed = 'https://github.com/acme/closed';
    mocks.projects.set('one', { remoteUrls: [shared] });
    mocks.projects.set('two', { remoteUrls: [shared] });
    mocks.projects.set('closed', { remoteUrls: [closed] });
    const client = createClient();
    const registration = createRegistration(client);
    registration.initialize();
    await registration.onProjectOpened('one');
    await registration.onProjectOpened('two');
    await registration.onProjectOpened('closed');
    await registration.onProjectClosed('closed');
    for (let generation = 0; generation < 2; generation++) {
      client.registerRepository.mockClear();
      for (const ready of mocks.workerReady) ready();
      await vi.waitFor(
        () =>
          expect(client.registerRepository).toHaveBeenCalledExactlyOnceWith({
            repositoryUrl: shared,
          }),
        { timeout: 10_000 }
      );
    }
    registration.dispose();
    client.registerRepository.mockClear();
    for (const ready of mocks.workerReady) ready();
    await Promise.resolve();
    expect(client.registerRepository).not.toHaveBeenCalled();
  });

  it('revalidates only unique current repositories on wake and removes the listener on disposal', async () => {
    const shared = 'https://github.com/acme/shared';
    const closed = 'https://github.com/acme/closed';
    mocks.projects.set('one', { remoteUrls: [shared] });
    mocks.projects.set('two', { remoteUrls: [shared] });
    mocks.projects.set('closed', { remoteUrls: [closed] });
    const client = createClient();
    const registration = createRegistration(client);
    registration.initialize();
    await registration.onProjectOpened('one');
    await registration.onProjectOpened('two');
    await registration.onProjectOpened('closed');
    await registration.onProjectClosed('closed');
    expect(client.refreshRepository).not.toHaveBeenCalled();
    for (const resume of mocks.resume) resume();
    await vi.waitFor(
      () =>
        expect(client.refreshRepository).toHaveBeenCalledExactlyOnceWith({
          repositoryUrl: shared,
          policy: 'if-stale',
        }),
      { timeout: 10_000 }
    );
    registration.dispose();
    expect(mocks.resume.size).toBe(0);
  });

  it('only cancels a shared repository after its last project closes', async () => {
    const repositoryUrl = 'https://github.com/acme/shared';
    mocks.projects.set('project-1', { remoteUrls: [repositoryUrl], subscribeRemotes: vi.fn() });
    mocks.projects.set('project-2', { remoteUrls: [repositoryUrl], subscribeRemotes: vi.fn() });
    const client = createClient();
    const registration = createRegistration(client);

    await registration.onProjectOpened('project-1');
    await registration.onProjectOpened('project-2');
    await registration.onProjectClosed('project-1');
    expect(client.releaseRepository).not.toHaveBeenCalled();

    await registration.onProjectClosed('project-2');
    expect(client.releaseRepository).toHaveBeenCalledWith({ repositoryUrl });
  });

  it.each(['releaseRepository', 'unregisterRepository'] as const)(
    'waits for a pending %s before registering a reopened repository',
    async (operation) => {
      const repositoryUrl = 'https://github.com/acme/repo';
      mocks.projects.set('project', { remoteUrls: [repositoryUrl] });
      const client = createClient();
      const registration = createRegistration(client);
      const events: string[] = [];
      client.registerRepository.mockImplementation(async () => {
        events.push('register');
        return ok();
      });
      await registration.onProjectOpened('project');
      let finish!: () => void;
      client[operation].mockImplementationOnce(async () => {
        events.push('stop started');
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        events.push('stop finished');
        return ok();
      });
      const closing =
        operation === 'releaseRepository'
          ? registration.onProjectClosed('project')
          : registration.deleteProjectData('project');
      await vi.waitFor(() => expect(finish).toBeDefined(), { timeout: 10_000 });
      const reopening = registration.onProjectOpened('project');
      try {
        await vi.waitFor(
          async () => {
            await expect(
              registration.resolveSyncIdentity(repositoryUrl, 'github')
            ).resolves.toEqual(ok({ integrationId: 'github', accountId: 'account-1' }));
          },
          { timeout: 10_000 }
        );
        expect(events).toEqual(['register', 'stop started']);
      } finally {
        finish();
        await Promise.all([closing, reopening]);
      }
      expect(events).toEqual(['register', 'stop started', 'stop finished', 'register']);
    }
  );

  it('does not register a route that finishes resolving after its project closes', async () => {
    const route = deferred<string[]>();
    const client = createClient();
    const registration = createRegistration(client, {
      resolveProjectRepositoryUrls: () => route.promise,
    });
    const opening = registration.onProjectOpened('project');
    await registration.onProjectClosed('project');
    route.resolve(['https://github.com/acme/stale']);
    await opening;

    expect(client.registerRepository).not.toHaveBeenCalled();
  });

  it('uses the latest account routes even when the initial project open is still resolving', async () => {
    const route = deferred<string[]>();
    const repositoryUrl = 'https://gitlab.example.com/acme/repo';
    const resolve = vi.fn(async () => [repositoryUrl]).mockImplementationOnce(() => route.promise);
    const client = createClient();
    let accountsChanged!: (providerId: string) => void;
    const registration = createRegistration(client, {
      resolveProjectRepositoryUrls: resolve,
      onAccountsChanged: (handler) => {
        accountsChanged = handler;
        return () => {};
      },
    });
    registration.initialize();
    const opening = registration.onProjectOpened('project');
    accountsChanged('gitlab');
    await vi.waitFor(() => {
      expect(client.registerRepository).toHaveBeenCalledExactlyOnceWith({ repositoryUrl });
    });
    route.resolve(['https://github.com/acme/stale']);
    await opening;
    expect(client.registerRepository).toHaveBeenCalledExactlyOnceWith({ repositoryUrl });
    expect(client.releaseRepository).not.toHaveBeenCalled();
    registration.dispose();
  });

  it('refreshes a shared repository once when its URL stays the same after an account change', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    mocks.projects.set('project-1', { remoteUrls: [repositoryUrl] });
    mocks.projects.set('project-2', { remoteUrls: [repositoryUrl] });
    const client = createClient();
    let accountsChanged!: (providerId: string) => void;
    const registration = createRegistration(client, {
      onAccountsChanged: (handler) => {
        accountsChanged = handler;
        return () => {};
      },
    });
    registration.initialize();
    await registration.onProjectOpened('project-1');
    await registration.onProjectOpened('project-2');
    accountsChanged('github');

    await vi.waitFor(() => {
      expect(client.registerRepository).toHaveBeenCalledTimes(4);
    });
    expect(client.refreshRepository).toHaveBeenCalledExactlyOnceWith({
      repositoryUrl,
      policy: 'force',
    });
    registration.dispose();
  });

  it('preserves pending account refresh when a remotes-changed refresh supersedes it', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    const firstAccountResolve = deferred<string[]>();
    const resolve = vi
      .fn(async () => [repositoryUrl])
      .mockResolvedValueOnce([repositoryUrl])
      .mockImplementationOnce(() => firstAccountResolve.promise)
      .mockResolvedValueOnce([repositoryUrl]);
    const client = createClient();
    let accountsChanged!: (providerId: string) => void;
    let remotesChanged!: () => void;
    const registration = createRegistration(client, {
      resolveProjectRepositoryUrls: resolve,
      subscribeToProjectRemotes: (_projectId, handler) => {
        remotesChanged = handler;
        return () => {};
      },
      onAccountsChanged: (handler) => {
        accountsChanged = handler;
        return () => {};
      },
    });
    registration.initialize();
    await registration.onProjectOpened('project');

    accountsChanged('github');
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    remotesChanged();
    await vi.waitFor(() => {
      expect(client.refreshRepository).toHaveBeenCalledExactlyOnceWith({
        repositoryUrl,
        policy: 'force',
      });
    });

    firstAccountResolve.resolve([repositoryUrl]);
    await Promise.resolve();
    expect(client.refreshRepository).toHaveBeenCalledOnce();
    registration.dispose();
  });

  it('forces a refresh when a second project resolves an already-registered shared URL after an account change', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    const p1AccountResolve = deferred<string[]>();
    const p2InitialResolve = deferred<string[]>();
    const resolve = vi.fn((projectId: string) => {
      if (projectId === 'project-1') {
        return resolve.mock.calls.filter(([id]) => id === 'project-1').length === 1
          ? Promise.resolve([repositoryUrl])
          : p1AccountResolve.promise;
      }
      return resolve.mock.calls.filter(([id]) => id === 'project-2').length === 1
        ? p2InitialResolve.promise
        : Promise.resolve([repositoryUrl]);
    });
    const client = createClient();
    let accountsChanged!: (providerId: string) => void;
    const registration = createRegistration(client, {
      resolveProjectRepositoryUrls: resolve,
      onAccountsChanged: (handler) => {
        accountsChanged = handler;
        return () => {};
      },
    });
    registration.initialize();
    await registration.onProjectOpened('project-1');
    const p2Opening = registration.onProjectOpened('project-2');
    await vi.waitFor(() =>
      expect(resolve.mock.calls.filter(([id]) => id === 'project-2')).toHaveLength(1)
    );

    accountsChanged('github');
    await vi.waitFor(() => {
      expect(client.refreshRepository).toHaveBeenCalledExactlyOnceWith({
        repositoryUrl,
        policy: 'force',
      });
    });

    await registration.onProjectClosed('project-1');
    p1AccountResolve.resolve([repositoryUrl]);
    p2InitialResolve.resolve([repositoryUrl]);
    await p2Opening;
    expect(client.refreshRepository).toHaveBeenCalledOnce();
    registration.dispose();
  });

  it('treats host-unavailable attachment errors as potentially using the changed provider', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    const host = hostReadiness(true);
    const clock = createManualClock();
    const client = createClient();
    let hostOnline = true;
    let accountsChanged!: (providerId: string) => void;
    const registration = createRegistration(client, {
      resolveProjectRepositoryUrls: vi.fn(async () => [repositoryUrl]),
      hostReadiness: () => host.readiness,
      onAccountsChanged: (handler) => {
        accountsChanged = handler;
        return () => {};
      },
      projectUsesProvider: (projectId, providerId) =>
        projectMayUseProvider(
          {
            requireAttached: () =>
              hostOnline
                ? ok({
                    hasRepository: true,
                    host: { type: 'remote' },
                    getRemoteUrls: async () => [repositoryUrl],
                  })
                : err({ type: 'host-unavailable' }),
            isRemoteHostReady: () => hostOnline,
            getProviderKnownHosts: (id) => (id === 'github' ? ['github.com'] : undefined),
            getOtherProvidersKnownHosts: () => ['gitlab.com'],
            listAccountHosts: async () => [],
          },
          projectId,
          providerId
        ),
      clock,
      random: () => 0,
    });
    registration.initialize();
    await registration.onProjectOpened('project');

    hostOnline = false;
    host.set(false);
    accountsChanged('github');
    await vi.waitFor(() => expect(host.subscribers).toBe(1));
    expect(client.refreshRepository).not.toHaveBeenCalled();

    hostOnline = true;
    host.set(true);
    await clock.advanceBy(0);
    await vi.waitFor(() => {
      expect(client.refreshRepository).toHaveBeenCalledExactlyOnceWith({
        repositoryUrl,
        policy: 'force',
      });
    });

    await expect(
      projectMayUseProvider(
        {
          requireAttached: () => err({ type: 'project-missing' }),
          isRemoteHostReady: () => true,
          getProviderKnownHosts: () => ['github.com'],
          getOtherProvidersKnownHosts: () => [],
          listAccountHosts: async () => [],
        },
        'project',
        'github'
      )
    ).resolves.toBe(false);
    registration.dispose();
  });

  it('preserves a pending account refresh while the project host is unavailable', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    mocks.projects.set('project', { remoteUrls: [repositoryUrl] });
    const host = hostReadiness(true);
    const clock = createManualClock();
    const client = createClient();
    const resolve = vi.fn(async () => [repositoryUrl]);
    let accountsChanged!: (providerId: string) => void;
    const registration = createRegistration(client, {
      resolveProjectRepositoryUrls: resolve,
      hostReadiness: () => host.readiness,
      onAccountsChanged: (handler) => {
        accountsChanged = handler;
        return () => {};
      },
      clock,
      random: () => 0,
    });
    registration.initialize();
    await registration.onProjectOpened('project');

    host.set(false);
    accountsChanged('github');
    await vi.waitFor(() => expect(host.subscribers).toBe(1));
    expect(resolve).toHaveBeenCalledOnce();
    expect(client.refreshRepository).not.toHaveBeenCalled();

    host.set(true);
    await clock.advanceBy(0);
    await vi.waitFor(() => {
      expect(client.refreshRepository).toHaveBeenCalledExactlyOnceWith({
        repositoryUrl,
        policy: 'force',
      });
    });
    registration.dispose();
  });

  it('preserves a pending account refresh when the unavailable host is replaced', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    mocks.projects.set('project', { remoteUrls: [repositoryUrl] });
    const oldHost = hostReadiness(true, 'host-old');
    const newHost = hostReadiness(true, 'host-new');
    let currentHost = oldHost;
    const invalidated = new Set<(key: string) => void>();
    const client = createClient();
    let accountsChanged!: (providerId: string) => void;
    const registration = createRegistration(client, {
      hostReadiness: () => currentHost.readiness,
      onHostInvalidated: (handler) => {
        invalidated.add(handler);
        return () => invalidated.delete(handler);
      },
      onAccountsChanged: (handler) => {
        accountsChanged = handler;
        return () => {};
      },
    });
    registration.initialize();
    await registration.onProjectOpened('project');

    oldHost.set(false);
    accountsChanged('github');
    await vi.waitFor(() => expect(oldHost.subscribers).toBe(1));
    currentHost = newHost;
    for (const handler of invalidated) handler('host-old');

    await vi.waitFor(() => {
      expect(client.refreshRepository).toHaveBeenCalledExactlyOnceWith({
        repositoryUrl,
        policy: 'force',
      });
    });
    registration.dispose();
  });

  it('refreshes only projects that may use the provider whose account changed', async () => {
    const githubUrl = 'https://github.com/acme/repo';
    const gitlabUrl = 'https://gitlab.com/acme/repo';
    mocks.projects.set('github-project', { remoteUrls: [githubUrl] });
    mocks.projects.set('gitlab-project', { remoteUrls: [gitlabUrl] });
    const client = createClient();
    let accountsChanged!: (providerId: string) => void;
    const registration = createRegistration(client, {
      onAccountsChanged: (handler) => {
        accountsChanged = handler;
        return () => {};
      },
      projectUsesProvider: async (projectId, providerId) =>
        projectId === 'gitlab-project' && providerId === 'gitlab',
    });
    registration.initialize();
    await registration.onProjectOpened('github-project');
    await registration.onProjectOpened('gitlab-project');

    accountsChanged('gitlab');

    await vi.waitFor(() => {
      expect(client.refreshRepository).toHaveBeenCalledExactlyOnceWith({
        repositoryUrl: gitlabUrl,
        policy: 'force',
      });
    });
    expect(client.refreshRepository).not.toHaveBeenCalledWith({
      repositoryUrl: githubUrl,
      policy: 'force',
    });
    registration.dispose();
  });

  it('treats refreshOpenProject as a no-op when the project is not open', async () => {
    const resolve = vi.fn(async () => ['https://github.com/acme/repo']);
    const client = createClient();
    const registration = createRegistration(client, {
      resolveProjectRepositoryUrls: resolve,
    });
    await registration.refreshOpenProject('closed-project');
    expect(resolve).not.toHaveBeenCalled();
    expect(client.registerRepository).not.toHaveBeenCalled();
  });

  it('does not block a different repository while a release is pending', async () => {
    const slow = 'https://github.com/acme/slow';
    const other = 'https://github.com/acme/other';
    mocks.projects.set('slow', { remoteUrls: [slow] });
    mocks.projects.set('other', { remoteUrls: [other] });
    const client = createClient();
    const registration = createRegistration(client);
    await registration.onProjectOpened('slow');
    let finish!: () => void;
    client.releaseRepository.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return ok();
    });
    const closing = registration.onProjectClosed('slow');
    await vi.waitFor(() => expect(finish).toBeDefined(), { timeout: 10_000 });
    try {
      const opening = registration.onProjectOpened('other');
      await vi.waitFor(
        () => expect(client.registerRepository).toHaveBeenCalledWith({ repositoryUrl: other }),
        { timeout: 10_000 }
      );
      await opening;
    } finally {
      finish();
      await closing;
    }
  });

  it('skips a queued release when the repository is referenced again before it runs', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    mocks.projects.set('project', { remoteUrls: [repositoryUrl] });
    const client = createClient();
    const registration = createRegistration(client);
    await registration.onProjectOpened('project');
    let finish!: () => void;
    client.registerRepository.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return ok();
    });
    const refreshing = registration.refreshProject('project');
    await vi.waitFor(() => expect(finish).toBeDefined(), { timeout: 10_000 });
    const closing = registration.onProjectClosed('project');
    const reopening = registration.onProjectOpened('project');
    try {
      await vi.waitFor(
        async () => {
          await expect(registration.resolveSyncIdentity(repositoryUrl, 'github')).resolves.toEqual(
            ok({ integrationId: 'github', accountId: 'account-1' })
          );
        },
        { timeout: 10_000 }
      );
    } finally {
      finish();
      await Promise.all([refreshing, closing, reopening]);
    }
    expect(client.releaseRepository).not.toHaveBeenCalled();
  });

  it('releases replayed interest if the project closes while registration is in flight', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    mocks.projects.set('project', { remoteUrls: [repositoryUrl] });
    const client = createClient();
    const registration = createRegistration(client);
    registration.initialize();
    await registration.onProjectOpened('project');
    let finish!: () => void;
    client.registerRepository.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return ok();
    });
    for (const ready of mocks.workerReady) ready();
    await vi.waitFor(() => expect(finish).toBeDefined(), { timeout: 10_000 });
    const closing = registration.onProjectClosed('project');
    finish();
    await closing;
    await vi.waitFor(() => expect(client.releaseRepository).toHaveBeenCalledTimes(2), {
      timeout: 10_000,
    });
    registration.dispose();
  });

  it('does not subscribe or register repositories when a project has no repository', async () => {
    mocks.projects.set('project-1', { remoteUrls: [] });
    const client = createClient();
    const registration = createRegistration(client);

    await registration.onProjectOpened('project-1');

    expect(client.registerRepository).not.toHaveBeenCalled();
  });

  it('unregisters repositories when their project is deleted', async () => {
    const repositoryUrl = 'https://github.com/acme/deleted';
    mocks.projects.set('project-1', { remoteUrls: [repositoryUrl], subscribeRemotes: vi.fn() });
    const client = createClient();
    const registration = createRegistration(client);

    await registration.onProjectOpened('project-1');
    await registration.deleteProjectData('project-1');

    expect(client.unregisterRepository).toHaveBeenCalledWith({ repositoryUrl });
  });

  describe('resolveSyncIdentity', () => {
    it('resolves the effective account of an open project at request time', async () => {
      const repositoryUrl = 'https://github.com/acme/repo';
      mocks.projects.set('project-1', { remoteUrls: [repositoryUrl], subscribeRemotes: vi.fn() });
      const registration = createRegistration(createClient());
      await registration.onProjectOpened('project-1');

      await expect(registration.resolveSyncIdentity(repositoryUrl, 'github')).resolves.toEqual(
        ok({ integrationId: 'github', accountId: 'account-1' })
      );

      // An account change is visible on the very next request — no event plumbing.
      mocks.resolveAuth.mockResolvedValue(ok({ accountId: 'account-2' }));
      await expect(registration.resolveSyncIdentity(repositoryUrl, 'github')).resolves.toEqual(
        ok({ integrationId: 'github', accountId: 'account-2' })
      );
    });

    it('fails closed when no open project references the repository', async () => {
      const registration = createRegistration(createClient());

      await expect(
        registration.resolveSyncIdentity('https://github.com/acme/unknown', 'github')
      ).resolves.toEqual(
        err({
          type: 'account_unresolvable',
          host: 'github.com',
          message: 'No open project references this repository.',
        })
      );
      expect(mocks.resolveAuth).not.toHaveBeenCalled();
    });

    it('fails closed on an unresolvable account pin, never a fallback identity', async () => {
      const repositoryUrl = 'https://github.com/acme/repo';
      mocks.projects.set('project-1', { remoteUrls: [repositoryUrl], subscribeRemotes: vi.fn() });
      mocks.resolveAuth.mockResolvedValue(
        err({
          type: 'account_selection_failed',
          message: 'The pinned GitHub account no longer exists.',
        })
      );
      const registration = createRegistration(createClient());
      await registration.onProjectOpened('project-1');

      await expect(registration.resolveSyncIdentity(repositoryUrl, 'github')).resolves.toEqual(
        err({
          type: 'account_unresolvable',
          host: 'github.com',
          message: 'The pinned GitHub account no longer exists.',
        })
      );
    });

    it('maps an explicitly disabled account to a quiet disabled status', async () => {
      const repositoryUrl = 'https://github.com/acme/repo';
      mocks.projects.set('project-1', { remoteUrls: [repositoryUrl], subscribeRemotes: vi.fn() });
      mocks.resolveAuth.mockResolvedValue(
        err({ type: 'disabled', message: 'GitHub API is disabled for this project.' })
      );
      const registration = createRegistration(createClient());
      await registration.onProjectOpened('project-1');

      await expect(registration.resolveSyncIdentity(repositoryUrl, 'github')).resolves.toEqual(
        err({
          type: 'integration_disabled',
          host: 'github.com',
          message: 'GitHub API is disabled for this project.',
        })
      );
    });

    it('maps a missing account inference to a connect prompt', async () => {
      const repositoryUrl = 'https://github.com/acme/repo';
      mocks.projects.set('project-1', { remoteUrls: [repositoryUrl], subscribeRemotes: vi.fn() });
      mocks.resolveAuth.mockResolvedValue(
        err({ type: 'unconfigured', message: 'No connected GitHub account matches this project.' })
      );
      const registration = createRegistration(createClient());
      await registration.onProjectOpened('project-1');

      await expect(registration.resolveSyncIdentity(repositoryUrl, 'github')).resolves.toEqual(
        err({
          type: 'auth_required',
          host: 'github.com',
          message: 'No connected GitHub account matches this project.',
          hint: 'Connect a GitHub account from settings.',
        })
      );
    });

    it('mentions GitLab when a GitLab project has no account', async () => {
      const repositoryUrl = 'https://gitlab.com/acme/repo';
      const client = createClient();
      const registration = createRegistration(client);
      await registration.onProjectOpened('project-1');
      // Replace the opened project's repository with a GitLab remote for this identity lookup.
      await registration.onProjectClosed('project-1');
      mocks.projects.set('project-1', { remoteUrls: [repositoryUrl] });
      mocks.resolveAuth.mockResolvedValueOnce(
        err({ type: 'unconfigured', message: 'No connected GitLab account matches this project.' })
      );
      await registration.onProjectOpened('project-1');

      const result = await registration.resolveSyncIdentity(repositoryUrl, 'gitlab');
      expect(result).toMatchObject({
        success: false,
        error: {
          hint: expect.stringContaining('GitLab'),
          message: expect.not.stringContaining('GitHub'),
        },
      });
      registration.dispose();
    });
  });

  it('re-resolves open projects and registers newly routable remotes when accounts change', async () => {
    let notifyAccountsChanged: ((providerId: string) => void) | undefined;
    const client = createClient();
    const repositoryUrl = 'https://gitlab.example.com/acme/repo';
    mocks.projects.set('project-1', { remoteUrls: [], subscribeRemotes: vi.fn() });
    const registration = createRegistration(client, {
      onAccountsChanged: (handler) => {
        notifyAccountsChanged = handler;
        return () => {
          notifyAccountsChanged = undefined;
        };
      },
    });
    registration.initialize();
    await registration.onProjectOpened('project-1');
    expect(client.registerRepository).not.toHaveBeenCalled();

    // Now an integration account is connected so the remote becomes routable.
    mocks.projects.set('project-1', { remoteUrls: [repositoryUrl], subscribeRemotes: vi.fn() });
    notifyAccountsChanged?.('gitlab');
    await vi.waitFor(() => {
      expect(client.registerRepository).toHaveBeenCalledWith({ repositoryUrl });
    });

    registration.dispose();
  });

  it('shares one registration between clones whose remotes differ only in letter case', async () => {
    const key = 'https://github.com/acme/repo';
    mocks.projects.set('project-1', { remoteUrls: ['https://github.com/Acme/Repo'] });
    mocks.projects.set('project-2', { remoteUrls: [key] });
    const client = createClient();
    const registration = createRegistration(client);
    await registration.onProjectOpened('project-1');
    await registration.onProjectOpened('project-2');
    expect(client.registerRepository.mock.calls).toEqual([
      [{ repositoryUrl: key }],
      [{ repositoryUrl: key }],
    ]);

    // Closing or deleting one clone must not stop the sync the other still uses.
    await registration.onProjectClosed('project-2');
    expect(client.releaseRepository).not.toHaveBeenCalled();
    mocks.resolveAuth.mockResolvedValueOnce(ok({ accountId: 'account-1' }));
    await expect(registration.resolveSyncIdentity(key, 'github')).resolves.toEqual(
      ok({ integrationId: 'github', accountId: 'account-1' })
    );
    await registration.onProjectClosed('project-1');
    expect(client.releaseRepository).toHaveBeenCalledWith({ repositoryUrl: key });
  });

  describe('resolveSyncIdentity', () => {
    it('uses the first referencing project that resolves an account', async () => {
      const repositoryUrl = 'https://github.com/acme/shared';
      mocks.projects.set('project-1', { remoteUrls: [repositoryUrl], subscribeRemotes: vi.fn() });
      mocks.projects.set('project-2', { remoteUrls: [repositoryUrl], subscribeRemotes: vi.fn() });
      const registration = createRegistration(createClient());
      await registration.onProjectOpened('project-1');
      await registration.onProjectOpened('project-2');
      mocks.resolveAuth
        .mockResolvedValueOnce(err({ type: 'account_selection_failed', message: 'Broken pin.' }))
        .mockResolvedValueOnce(ok({ accountId: 'account-2' }));

      await expect(registration.resolveSyncIdentity(repositoryUrl, 'github')).resolves.toEqual(
        ok({ integrationId: 'github', accountId: 'account-2' })
      );
    });
  });
});

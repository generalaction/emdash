import { hostRef } from '@emdash/core/primitives/host/api';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { createManualClock } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectProvider } from '@core/features/projects/api/node/project-provider';
import { createProjectAttachmentManager } from '@core/features/projects/node/project-attachment-manager';
import type { Project } from '@core/primitives/projects/api';
import { createWorkerHostAvailability } from '@core/services/hosts/node/worker-host-availability';
import {
  projectHostReadiness,
  projectMayUseProvider,
  PullRequestsRegistration,
} from '@core/services/pull-requests/node/pull-requests-registration';

describe('PullRequestsRegistration with ProjectAttachmentManager', () => {
  it('defers an account refresh while an SSH host is offline without unregistering the repository', async () => {
    const repositoryUrl = 'https://github.com/acme/repo';
    const host = hostRef('remote', 'ssh-1');
    const project: Extract<Project, { type: 'ssh' }> = {
      type: 'ssh',
      id: 'ssh-project',
      name: 'SSH Project',
      path: '/repo',
      connectionId: 'ssh-1',
    } as Extract<Project, { type: 'ssh' }>;

    const scope = createScope({ label: 'pr-registration-attachment-test' });
    const clock = createManualClock();
    const availability = createWorkerHostAvailability({
      scope,
      readiness: { prepare: async () => ok() },
    });

    const provider = {
      hasRepository: true,
      host,
      dispose: vi.fn(async () => {}),
    } as unknown as ProjectProvider;

    const manager = createProjectAttachmentManager({
      scope,
      availability,
      adapter: {
        loadProject: async () => project,
        statRepository: async () => ok({ type: 'directory' as const }),
        open: async () => ok(provider),
      },
    });

    const owner = createScope({ label: 'project-owner' });
    manager.track(project.id, owner);
    await vi.waitFor(() => expect(manager.requireAttached(project.id)).toEqual(ok(provider)));

    const client = {
      registerRepository: vi.fn(async () => ok<void>(undefined)),
      unregisterRepository: vi.fn(async () => ok<void>(undefined)),
      releaseRepository: vi.fn(async () => ok<void>(undefined)),
      refreshRepository: vi.fn(async () => ok<void>(undefined)),
    };

    let accountsChanged!: (providerId: string) => void;
    const registration = new PullRequestsRegistration({
      getClient: async () => client,
      onProjectOpened: () => () => {},
      onProjectClosed: () => () => {},
      onWorkerReady: () => () => {},
      onResume: () => () => {},
      subscribeToProjectRemotes: () => () => {},
      resolveProjectRepositoryUrls: async (projectId) => {
        const attached = manager.requireAttached(projectId);
        if (!attached.success || !attached.data.hasRepository) return [];
        return [repositoryUrl];
      },
      resolveProjectAuthContext: async () => ok({ accountId: 'acct-1' }),
      onAccountsChanged: (handler) => {
        accountsChanged = handler;
        return () => {};
      },
      projectUsesProvider: (projectId, providerId) =>
        projectMayUseProvider(
          {
            requireAttached: (id) => {
              const attached = manager.requireAttached(id);
              if (!attached.success) return attached;
              return ok({
                hasRepository: attached.data.hasRepository,
                host: attached.data.host,
                getRemoteUrls: async () => [repositoryUrl],
              });
            },
            isRemoteHostReady: (targetHost) =>
              peek(availability.state(targetHost as typeof host)).kind === 'ready',
            getProviderKnownHosts: (id) => (id === 'github' ? ['github.com'] : undefined),
            getOtherProvidersKnownHosts: () => ['gitlab.com'],
            listAccountHosts: async () => [],
          },
          projectId,
          providerId
        ),
      hostReadiness: (projectId) =>
        projectHostReadiness(
          {
            requireAttached: (id) => manager.requireAttached(id),
            hostAvailabilityState: (targetHost) => availability.state(targetHost),
          },
          projectId
        ),
      clock,
      random: () => 0,
    });

    try {
      registration.initialize();
      await registration.onProjectOpened(project.id);
      expect(client.registerRepository).toHaveBeenCalledExactlyOnceWith({ repositoryUrl });

      // Host goes offline: requireAttached returns host-unavailable.
      availability.suspend(host);
      expect(manager.requireAttached(project.id)).toMatchObject({
        success: false,
        error: { type: 'host-unavailable', host },
      });

      // Account change must defer rather than running and releasing the repository.
      accountsChanged('github');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(client.releaseRepository).not.toHaveBeenCalled();
      expect(client.refreshRepository).not.toHaveBeenCalled();

      // When the host returns, the deferred refresh runs and force-syncs the repository.
      await expect(manager.recover(project.id)).resolves.toEqual(ok());
      await vi.waitFor(() => expect(availability.stateFor(host).kind).toBe('ready'));
      await clock.advanceBy(0);
      await vi.waitFor(() => {
        expect(client.refreshRepository).toHaveBeenCalledExactlyOnceWith({
          repositoryUrl,
          policy: 'force',
        });
      });
      expect(client.releaseRepository).not.toHaveBeenCalled();
      await expect(registration.resolveSyncIdentity(repositoryUrl, 'github')).resolves.toEqual(
        ok({ integrationId: 'github', accountId: 'acct-1' })
      );
    } finally {
      registration.dispose();
      await manager.dispose();
      await owner.dispose();
      await scope.dispose();
    }
  });
});

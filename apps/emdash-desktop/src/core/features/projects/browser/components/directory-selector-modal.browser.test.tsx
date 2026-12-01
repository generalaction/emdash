import { hostRef, type HostRef } from '@emdash/core/primitives/host/api';
import { runtimeHostUnavailable } from '@emdash/core/primitives/runtime-resolution/api';
import type { DirectoryEntry } from '@emdash/core/runtimes/files/api';
import { ok } from '@emdash/shared';
import { waitFor } from '@emdash/shared/testing';
import { Dialog } from '@emdash/ui/react/primitives';
import { cell, expose } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostsContract,
  type ExplicitRecoveryCause,
  type HostAvailabilityState,
} from '@core/services/hosts/api';
import type { ProjectDirectoryPickerClient } from './add-project-modal/project-directory-picker';
import type { DirectoryHostsClient } from './add-project-modal/use-remote-host-availability';
import { DirectorySelectorModal } from './directory-selector-modal';

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  dismiss: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({
    complete: mocks.complete,
    dismiss: mocks.dismiss,
  }),
}));

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({
    navigate: mocks.navigate,
  }),
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

function createHostsFixture(initial: HostAvailabilityState) {
  const availabilityCell = cell<HostAvailabilityState>(initial);
  const availabilityProvider = expose(hostsContract.availability, {
    state: () => availabilityCell,
  });
  const requestReady = vi.fn(async (_input: { host: HostRef; cause: ExplicitRecoveryCause }) => {});
  const wire = createTestWire(
    hostsContract,
    {
      availability: availabilityProvider,
      disconnect: vi.fn(async () => {}),
      requestReady,
      wake: vi.fn(async () => {}),
      serverStates: expose(hostsContract.serverStates, {
        runtime: () => cell({}),
      }),
      refreshServerState: vi.fn(async () => {}),
      installServer: vi.fn(async () => {}),
      startServer: vi.fn(async () => {}),
      stopServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
      updateServer: vi.fn(async () => {}),
    },
    { validate: 'full' }
  );
  const getHostsClient = async (): Promise<DirectoryHostsClient> => wire.client;
  return {
    availabilityCell,
    requestReady,
    getHostsClient,
    async dispose() {
      await wire.dispose();
      await availabilityProvider.dispose();
    },
  };
}

function createProjectsFixture() {
  const getHostHomeDir = vi.fn(async () => '/home/dev');
  const listHostDirectory = vi.fn(async () =>
    ok({
      entries: [entry('app-repo', 'directory', true), entry('docs', 'directory')],
    })
  );
  const ensureDefaultRepositoriesRoot = vi.fn(async () => ok('/home/dev/repos'));
  const getProjectsClient = async () =>
    ({
      getHostHomeDir,
      listHostDirectory,
      ensureDefaultRepositoriesRoot,
    }) as unknown as ProjectDirectoryPickerClient;
  return { getHostHomeDir, listHostDirectory, ensureDefaultRepositoriesRoot, getProjectsClient };
}

function entry(name: string, kind: DirectoryEntry['kind'], isRepository = false): DirectoryEntry {
  return { name, kind, size: 0, mtimeMs: 0, isRepository };
}

describe('DirectorySelectorModal', () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  const disposers: Array<() => Promise<void>> = [];

  beforeEach(() => {
    mocks.complete.mockReset();
    mocks.dismiss.mockReset();
    mocks.navigate.mockReset();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    host.remove();
    while (disposers.length > 0) {
      await disposers.pop()?.();
    }
  });

  it('connects a not-yet-connected machine, shows progress, and loads directories once ready', async () => {
    const hosts = createHostsFixture({ kind: 'unavailable', recovery: 'eligible' });
    disposers.push(() => hosts.dispose());
    const projects = createProjectsFixture();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Dialog.Root open>
            <DirectorySelectorModal
              connectionId="ssh-new"
              machineName="Dev Box"
              getProjectsClient={projects.getProjectsClient}
              getHostsClient={hosts.getHostsClient}
            />
          </Dialog.Root>
        </QueryClientProvider>
      );
    });

    await waitFor(() => hosts.requestReady.mock.calls.length === 1);
    expect(hosts.requestReady.mock.calls[0]?.[0]).toEqual({
      host: hostRef('remote', 'ssh-new'),
      cause: 'connect',
    });
    expect(projects.getHostHomeDir).not.toHaveBeenCalled();
    expect(projects.listHostDirectory).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Connecting to Dev Box...');
    expect(document.body.textContent).not.toContain('Host runtime is not currently usable');

    await act(async () => {
      hosts.availabilityCell.set({ kind: 'preparing', phase: 'provisioning', attempt: 1 });
    });
    await waitFor(
      () => document.body.textContent?.includes('Preparing workspace server on Dev Box...') ?? false
    );
    expect(projects.getHostHomeDir).not.toHaveBeenCalled();

    await act(async () => {
      hosts.availabilityCell.set({ kind: 'ready', generation: 1 });
    });
    await waitFor(() => document.body.textContent?.includes('app-repo') ?? false);
    expect(projects.getHostHomeDir).toHaveBeenCalledOnce();
    expect(projects.listHostDirectory).toHaveBeenCalled();
  });

  it('does not request reconnect when the machine is already ready', async () => {
    const hosts = createHostsFixture({ kind: 'ready', generation: 2 });
    disposers.push(() => hosts.dispose());
    const projects = createProjectsFixture();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Dialog.Root open>
            <DirectorySelectorModal
              connectionId="ssh-ready"
              machineName="Ready Box"
              getProjectsClient={projects.getProjectsClient}
              getHostsClient={hosts.getHostsClient}
            />
          </Dialog.Root>
        </QueryClientProvider>
      );
    });

    await waitFor(() => document.body.textContent?.includes('app-repo') ?? false);
    expect(hosts.requestReady).not.toHaveBeenCalled();
    expect(projects.getHostHomeDir).toHaveBeenCalledOnce();
    expect(projects.listHostDirectory).toHaveBeenCalled();
  });

  it('shows actionable error with Retry and Open Machines when connection fails', async () => {
    const hosts = createHostsFixture({ kind: 'unavailable', recovery: 'eligible' });
    disposers.push(() => hosts.dispose());
    const projects = createProjectsFixture();
    const onOpenMachineSettings = vi.fn();

    hosts.requestReady.mockImplementationOnce(async () => {
      hosts.availabilityCell.set({
        kind: 'unavailable',
        recovery: 'waiting',
        issue: runtimeHostUnavailable(
          hostRef('remote', 'ssh-fail'),
          'connection-failed',
          'SSH authentication failed.'
        ),
      });
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Dialog.Root open>
            <DirectorySelectorModal
              connectionId="ssh-fail"
              machineName="Build Host"
              getProjectsClient={projects.getProjectsClient}
              getHostsClient={hosts.getHostsClient}
              onOpenMachineSettings={onOpenMachineSettings}
            />
          </Dialog.Root>
        </QueryClientProvider>
      );
    });

    await waitFor(
      () => document.body.textContent?.includes('Could not connect to Build Host') ?? false
    );
    expect(document.body.textContent).toContain('SSH authentication failed.');
    expect(document.body.textContent).toContain('Settings → Machines');

    const retryButton = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Retry'
    );
    expect(retryButton).toBeDefined();
    await act(async () => {
      retryButton!.click();
    });
    expect(hosts.requestReady.mock.calls.at(-1)?.[0]).toEqual({
      host: hostRef('remote', 'ssh-fail'),
      cause: 'retry',
    });

    const openMachinesButton = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Open Machines'
    );
    expect(openMachinesButton).toBeDefined();
    await act(async () => {
      openMachinesButton!.click();
    });
    expect(mocks.dismiss).toHaveBeenCalledOnce();
    expect(onOpenMachineSettings).toHaveBeenCalledOnce();
  });

  it('connects a previously user-disconnected machine when opened', async () => {
    const hosts = createHostsFixture({ kind: 'suspended', reason: 'user-disconnected' });
    disposers.push(() => hosts.dispose());
    const projects = createProjectsFixture();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Dialog.Root open>
            <DirectorySelectorModal
              connectionId="ssh-suspended"
              machineName="Paused Box"
              getProjectsClient={projects.getProjectsClient}
              getHostsClient={hosts.getHostsClient}
            />
          </Dialog.Root>
        </QueryClientProvider>
      );
    });

    await waitFor(() => hosts.requestReady.mock.calls.length === 1);
    expect(hosts.requestReady.mock.calls[0]?.[0]).toEqual({
      host: hostRef('remote', 'ssh-suspended'),
      cause: 'connect',
    });
    expect(document.body.textContent).toContain('Connecting to Paused Box...');

    await act(async () => {
      hosts.availabilityCell.set({ kind: 'ready', generation: 1 });
    });
    await waitFor(() => document.body.textContent?.includes('app-repo') ?? false);
  });
});

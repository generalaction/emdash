import '@emdash/ui/style.css';
import { hostRef, type HostRef } from '@emdash/core/primitives/host/api';
import { runtimeHostUnavailable } from '@emdash/core/primitives/runtime-resolution/api';
import type { DirectoryEntry } from '@emdash/core/runtimes/files/api';
import { ok } from '@emdash/shared';
import { waitFor } from '@emdash/shared/testing';
import { Dialog } from '@emdash/ui/react/primitives';
import { cell, expose } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { settingsViewDef } from '@core/features/settings/contributions/views';
import {
  hostsContract,
  type ExplicitRecoveryCause,
  type HostAvailabilityState,
} from '@core/services/hosts/api';
import { AddProjectModal } from './add-project-modal/add-project-modal';
import type { ProjectDirectoryPickerClient } from './add-project-modal/project-directory-picker';
import type { DirectoryHostsClient } from './add-project-modal/use-remote-host-availability';
import { DirectorySelectorModal } from './directory-selector-modal';

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  dismiss: vi.fn(),
  navigate: vi.fn(),
  openModal: vi.fn(),
  getHostsClient: vi.fn(),
  getProjectsClient: vi.fn(),
  startProjectCreation: vi.fn(),
  openSelectDirectoryDialog: vi.fn(),
}));

vi.mock('@core/manifests/browser/modal-api', () => ({
  openModal: mocks.openModal,
  useOpenModal: () => mocks.openModal,
  useModalController: () => ({
    complete: mocks.complete,
    dismiss: mocks.dismiss,
    setCloseGuard: vi.fn(),
  }),
}));

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({
    navigate: mocks.navigate,
  }),
}));

vi.mock('@core/services/hosts/api/client', () => ({
  getHostsClient: mocks.getHostsClient,
}));
vi.mock('@core/features/projects/api/browser/client', async (original) => ({
  ...(await original<object>()),
  getProjectsWireClient: mocks.getProjectsClient,
}));
vi.mock('@core/features/machines/contributions/app-stores', async (original) => ({
  ...(await original<object>()),
  getMachinesStore: () => ({
    connections: [{ id: 'ssh-project', name: 'Project Box' }],
    stateFor: () => 'disconnected',
  }),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', async (original) => ({
  ...(await original<object>()),
  getProjectManagerStore: () => ({ startProjectCreation: mocks.startProjectCreation }),
}));
vi.mock('@core/features/integrations/api/browser/use-provider-accounts', async (original) => ({
  ...(await original<object>()),
  useAccounts: () => ({ data: [] }),
}));
vi.mock('@core/primitives/desktop-host/browser/host-client', async (original) => ({
  ...(await original<object>()),
  getHostClient: async () => ({ openSelectDirectoryDialog: mocks.openSelectDirectoryDialog }),
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

function createHostsFixture(
  initial: HostAvailabilityState,
  statesById: Record<string, HostAvailabilityState> = {}
) {
  const availabilityCell = cell<HostAvailabilityState>(initial);
  const hostCells = new Map(Object.entries(statesById).map(([id, state]) => [id, cell(state)]));
  const availabilityProvider = expose(hostsContract.availability, {
    state: ({ host }) => hostCells.get(host.id) ?? availabilityCell,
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

  it('offers Connect for an idle machine, then shows progress and loads directories once ready', async () => {
    const hosts = createHostsFixture({ kind: 'unavailable', recovery: 'eligible' });
    disposers.push(() => hosts.dispose());
    const projects = createProjectsFixture();

    await act(async () => {
      root.render(
        <StrictMode>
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
        </StrictMode>
      );
    });

    const connect = page.getByRole('button', { name: 'Connect', exact: true });
    await expect.element(connect).toBeVisible();
    expect(hosts.requestReady).not.toHaveBeenCalled();
    await act(async () => connect.click());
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
    expect(hosts.requestReady).toHaveBeenCalledOnce();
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
            />
          </Dialog.Root>
        </QueryClientProvider>
      );
    });

    await act(async () => page.getByRole('button', { name: 'Connect', exact: true }).click());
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
    expect(mocks.navigate).toHaveBeenCalledWith(
      settingsViewDef({ tab: 'connections', detail: ['ssh-fail'] })
    );
  });

  it('offers Connect and keeps Select disabled after an explicit disconnect', async () => {
    const hosts = createHostsFixture({ kind: 'suspended', reason: 'user-disconnected' });
    disposers.push(() => hosts.dispose());
    const projects = createProjectsFixture();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Dialog.Root open>
            <Dialog.Content size="lg">
              <DirectorySelectorModal
                connectionId="ssh-suspended"
                machineName="Paused Box"
                initialPath="/home/dev/app-repo"
                getProjectsClient={projects.getProjectsClient}
                getHostsClient={hosts.getHostsClient}
              />
            </Dialog.Content>
          </Dialog.Root>
        </QueryClientProvider>
      );
    });

    await expect.element(page.getByText('Paused Box is not connected')).toBeVisible();
    await expect
      .poll(() => {
        const path = document.querySelector('[data-slot="dialog-body"] input');
        const footer = document.querySelector('[data-slot="dialog-footer"]');
        return path && footer
          ? path.getBoundingClientRect().bottom <= footer.getBoundingClientRect().top
          : false;
      })
      .toBe(true);
    expect(hosts.requestReady).not.toHaveBeenCalled();
    await expect.element(page.getByRole('button', { name: /^Select(?: |$)/ })).toBeDisabled();
    await act(async () => {
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
    });
    expect(hosts.requestReady).toHaveBeenCalledOnce();
    expect(hosts.requestReady.mock.calls[0]?.[0]).toEqual({
      host: hostRef('remote', 'ssh-suspended'),
      cause: 'connect',
    });

    await act(async () => {
      hosts.availabilityCell.set({ kind: 'ready', generation: 1 });
    });
    await expect.element(page.getByRole('button', { name: /^app-repo / })).toBeVisible();
    await expect.element(page.getByRole('button', { name: /^Select(?: |$)/ })).toBeEnabled();
  });

  it('never reads directories for a new machine using the old machine’s ready generation', async () => {
    const hosts = createHostsFixture(
      { kind: 'suspended', reason: 'user-disconnected' },
      { 'ssh-ready': { kind: 'ready', generation: 1 } }
    );
    disposers.push(() => hosts.dispose());
    const projects = createProjectsFixture();

    const render = (connectionId: string) =>
      act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <Dialog.Root open>
              <DirectorySelectorModal
                connectionId={connectionId}
                ensureDefaultRoot
                getProjectsClient={projects.getProjectsClient}
                getHostsClient={hosts.getHostsClient}
              />
            </Dialog.Root>
          </QueryClientProvider>
        );
      });

    await render('ssh-ready');
    await waitFor(() => projects.listHostDirectory.mock.calls.length > 0);
    projects.getHostHomeDir.mockClear();
    projects.ensureDefaultRepositoriesRoot.mockClear();
    projects.listHostDirectory.mockClear();

    await render('ssh-offline');
    expect(projects.getHostHomeDir).not.toHaveBeenCalled();
    expect(projects.ensureDefaultRepositoriesRoot).not.toHaveBeenCalled();
    expect(projects.listHostDirectory).not.toHaveBeenCalled();
  });

  it('offers a retry if an acknowledged connect produces no availability update', async () => {
    const hosts = createHostsFixture({ kind: 'unavailable', recovery: 'eligible' });
    disposers.push(() => hosts.dispose());
    const projects = createProjectsFixture();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Dialog.Root open>
            <DirectorySelectorModal
              connectionId="ssh-stalled"
              machineName="Stalled Box"
              getProjectsClient={projects.getProjectsClient}
              getHostsClient={hosts.getHostsClient}
            />
          </Dialog.Root>
        </QueryClientProvider>
      );
    });

    await act(async () => page.getByRole('button', { name: 'Connect', exact: true }).click());
    await waitFor(() => hosts.requestReady.mock.calls.length === 1);
    await expect
      .element(page.getByRole('button', { name: 'Retry', exact: true }), { timeout: 6_000 })
      .toBeVisible();
    expect(projects.getHostHomeDir).not.toHaveBeenCalled();
  }, 10_000);

  it('reopens at the browsed folder after a reconnect', async () => {
    const hosts = createHostsFixture({ kind: 'ready', generation: 1 });
    disposers.push(() => hosts.dispose());
    const projects = createProjectsFixture();

    await act(async () => {
      root.render(
        <StrictMode>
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
        </StrictMode>
      );
    });

    await waitFor(() => document.body.textContent?.includes('docs') ?? false);
    await act(async () => {
      await page.getByRole('textbox', { name: 'Directory location' }).fill('/home/dev/docs');
      await page.getByRole('button', { name: 'Go', exact: true }).click();
    });
    await waitFor(() =>
      (projects.listHostDirectory.mock.calls as unknown as unknown[][]).some(([arg]) =>
        JSON.stringify(arg).includes('"docs"')
      )
    );

    await act(async () => {
      hosts.availabilityCell.set({ kind: 'suspended', reason: 'user-disconnected' });
    });
    await expect.element(page.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
    projects.listHostDirectory.mockClear();

    await act(async () => {
      hosts.availabilityCell.set({ kind: 'ready', generation: 2 });
    });
    await waitFor(() => projects.listHostDirectory.mock.calls.length > 0);
    const lastCall = JSON.stringify(
      (projects.listHostDirectory.mock.calls as unknown as unknown[][]).at(-1)?.[0]
    );
    expect(lastCall).toContain('"docs"');
    expect(page.getByPlaceholder('/home/user/project').element()).toHaveProperty(
      'value',
      '/home/dev/docs'
    );
  });

  it.each(['local', 'ssh'] as const)(
    'requires readiness on submit for remote projects and preserves the local chooser (%s)',
    async (strategy) => {
      const hosts = createHostsFixture({ kind: 'ready', generation: 1 });
      disposers.push(() => hosts.dispose());
      mocks.getHostsClient.mockImplementation(hosts.getHostsClient);
      const getDefaultRepositoriesRoot = vi.fn(async () => ok('/home/dev/repos'));
      const inspectProjectPath = vi.fn(async () => ({ isDirectory: true, isGitRepo: true }));
      mocks.getProjectsClient.mockResolvedValue({ getDefaultRepositoriesRoot, inspectProjectPath });
      mocks.openModal.mockResolvedValue(ok({ path: '/home/dev/app-repo' }));
      mocks.openSelectDirectoryDialog.mockResolvedValue('/home/dev/app-repo');

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <Dialog.Root open>
              <Dialog.Content>
                <AddProjectModal strategy={strategy} />
              </Dialog.Content>
            </Dialog.Root>
          </QueryClientProvider>
        );
      });

      const create = page.getByRole('button', { name: /^Create(?: Ctrl| Alt| Meta|$)/ });
      await act(async () => {
        await page.getByRole('button', { name: 'Select a directory' }).click();
      });
      await expect.element(create).toBeEnabled();
      expect(inspectProjectPath).toHaveBeenCalledWith(
        strategy === 'local'
          ? { type: 'local', path: '/home/dev/app-repo' }
          : { type: 'ssh', connectionId: 'ssh-project', path: '/home/dev/app-repo' }
      );

      if (strategy === 'local') {
        expect(mocks.openSelectDirectoryDialog).toHaveBeenCalledOnce();
        expect(mocks.getHostsClient).not.toHaveBeenCalled();
        return;
      }

      await act(async () => {
        hosts.availabilityCell.set({ kind: 'suspended', reason: 'user-disconnected' });
      });
      await expect.element(create).toBeDisabled();
      expect(hosts.requestReady).not.toHaveBeenCalled();
      expect(mocks.startProjectCreation).not.toHaveBeenCalled();

      await act(async () => {
        hosts.availabilityCell.set({ kind: 'ready', generation: 2 });
      });
      await expect.element(create).toBeEnabled();
      expect(inspectProjectPath).toHaveBeenCalledTimes(2);
      expect(getDefaultRepositoriesRoot).toHaveBeenCalledTimes(2);
    }
  );
});

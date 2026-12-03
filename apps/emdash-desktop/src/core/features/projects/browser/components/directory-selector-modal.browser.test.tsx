import '../../../../../renderer/index.css';
import { hostRef, type HostRef } from '@emdash/core/primitives/host/api';
import { runtimeHostUnavailable } from '@emdash/core/primitives/runtime-resolution/api';
import { Dialog } from '@emdash/ui/react/primitives';
import { cell, expose, remote } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { modalStore } from '@core/primitives/modals/react/modal-store';
import {
  hostsContract,
  type ExplicitRecoveryCause,
  type HostAvailabilityState,
} from '@core/services/hosts/api';
import {
  resetHostAvailabilityRemoteForTests,
  type HostsClient,
} from '@core/services/hosts/api/client';
import { AddProjectModal } from './add-project-modal/add-project-modal';
import type { ProjectDirectoryPickerClient } from './add-project-modal/project-directory-picker';
import { DirectorySelectorModal } from './directory-selector-modal';

const mocks = vi.hoisted(() => ({
  hostsClient: null as HostsClient | null,
  availabilityRemote: null as ReturnType<typeof remote<typeof hostsContract.availability>> | null,
  machines: [] as Array<{ id: string; name: string; host: string; username: string }>,
  modalDismiss: vi.fn(),
  modalComplete: vi.fn(),
  modalSetCloseGuard: vi.fn(),
  navigate: vi.fn(),
  inspectProjectPath: vi.fn(),
  getDefaultRepositoriesRoot: vi.fn(),
}));

vi.mock('@core/services/hosts/api/client', () => ({
  getHostsClient: async () => {
    if (!mocks.hostsClient) throw new Error('Hosts client not configured');
    return mocks.hostsClient;
  },
  getHostAvailabilityRemote: async () => {
    if (!mocks.availabilityRemote) throw new Error('Availability remote not configured');
    return mocks.availabilityRemote;
  },
  resetHostAvailabilityRemoteForTests: async () => {
    await mocks.availabilityRemote?.dispose();
    mocks.availabilityRemote = null;
  },
}));

vi.mock('@core/features/machines/contributions/app-stores', () => ({
  getMachinesStore: () => ({
    connections: mocks.machines,
    stateFor: () => ({ status: 'disconnected' }),
  }),
}));

vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({
    dismiss: mocks.modalDismiss,
    complete: mocks.modalComplete,
    setCloseGuard: mocks.modalSetCloseGuard,
  }),
  useOpenModal: (id: string) =>
    vi.fn(async () =>
      id === 'directorySelectorModal'
        ? { success: true, data: { path: '/home/dev/projects/emdash' } }
        : { success: false }
    ),
}));

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: mocks.navigate }),
}));

vi.mock('@core/features/integrations/api/browser/use-provider-accounts', () => ({
  useAccounts: () => ({ data: [], isPending: false }),
}));

vi.mock('@core/features/projects/api/browser/client', () => ({
  getProjectsWireClient: async () => ({
    inspectProjectPath: mocks.inspectProjectPath,
    getDefaultRepositoriesRoot: mocks.getDefaultRepositoriesRoot,
  }),
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectManagerStore: () => ({ startProjectCreation: vi.fn() }),
  getProjectSettingsStore: () => null,
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

function createMockHostsRuntime(initialByHost: Record<string, HostAvailabilityState>) {
  const states = new Map<string, ReturnType<typeof cell<HostAvailabilityState>>>();
  const getCell = (id: string) => {
    let entry = states.get(id);
    if (!entry) {
      entry = cell<HostAvailabilityState>(
        initialByHost[id] ?? { kind: 'unavailable', recovery: 'eligible' }
      );
      states.set(id, entry);
    }
    return entry;
  };
  const availabilityProvider = expose(hostsContract.availability, {
    state: ({ host }) => getCell(host.id),
  });
  const serverStatesProvider = expose(hostsContract.serverStates, {
    runtime: () => cell({}),
  });
  const requestReady = vi.fn(async (_input: { host: HostRef; cause: ExplicitRecoveryCause }) => {});
  const wire = createTestWire(
    hostsContract,
    {
      availability: availabilityProvider,
      disconnect: vi.fn(async () => {}),
      requestReady,
      wake: vi.fn(async () => {}),
      serverStates: serverStatesProvider,
      refreshServerState: vi.fn(async () => {}),
      installServer: vi.fn(async () => {}),
      startServer: vi.fn(async () => {}),
      stopServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
      updateServer: vi.fn(async () => {}),
    },
    { validate: 'full' }
  );
  mocks.hostsClient = wire.client as HostsClient;
  mocks.availabilityRemote = remote(hostsContract.availability, wire.client.availability, {
    lingerMs: 15_000,
  });

  return {
    requestReady,
    setState: (id: string, next: HostAvailabilityState) => getCell(id).set(next),
    dispose: async () => {
      await resetHostAvailabilityRemoteForTests();
      await wire.dispose();
      await availabilityProvider.dispose();
      await serverStatesProvider.dispose();
      mocks.hostsClient = null;
    },
  };
}

function createProjectsClient() {
  const listHostDirectory = vi.fn(async (input: { path: { segments?: string[] } }) => {
    const joined = `/${(input.path.segments ?? []).join('/')}`;
    if (joined === '/home/dev/projects') {
      return {
        success: true as const,
        data: {
          entries: [{ name: 'emdash', path: 'emdash', kind: 'directory' as const }],
        },
      };
    }
    return {
      success: true as const,
      data: {
        entries: [
          { name: 'projects', path: 'projects', kind: 'directory' as const },
          { name: 'docs', path: 'docs', kind: 'directory' as const },
        ],
      },
    };
  });
  const getHostHomeDir = vi.fn(async () => '/home/dev');
  const ensureDefaultRepositoriesRoot = vi.fn(async () => ({
    success: true as const,
    data: '/home/dev/projects',
  }));
  const projectsClient = {
    listHostDirectory,
    getHostHomeDir,
    ensureDefaultRepositoriesRoot,
  } as unknown as ProjectDirectoryPickerClient;
  return { projectsClient, listDirectory: listHostDirectory, getHostHomeDir };
}

function mount(element: React.ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRoot(host);
  return {
    host,
    render: async (next: React.ReactNode = element) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <Dialog.Root open modal={false}>
              <Dialog.Content style={{ animation: 'none', height: '600px', maxHeight: '80vh' }}>
                {next}
              </Dialog.Content>
            </Dialog.Root>
          </QueryClientProvider>
        );
      });
    },
    unmount: async () => {
      await act(async () => root.unmount());
      queryClient.clear();
      host.remove();
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.machines = [
    { id: 'box-1', name: 'Dev Box', host: 'dev.example', username: 'dev' },
    { id: 'box-2', name: 'Offline Box', host: 'offline.example', username: 'dev' },
  ];
  mocks.inspectProjectPath.mockResolvedValue({ isDirectory: true, isGitRepo: true });
  mocks.getDefaultRepositoriesRoot.mockResolvedValue({
    success: true,
    data: '/home/dev/projects',
  });
});

afterEach(async () => {
  await resetHostAvailabilityRemoteForTests();
});

describe('DirectorySelectorModal', () => {
  it('waits for Connect when not connected, then lists once ready', async () => {
    const hosts = createMockHostsRuntime({
      'box-1': { kind: 'unavailable', recovery: 'eligible' },
    });
    const { projectsClient, listDirectory, getHostHomeDir } = createProjectsClient();
    const view = mount(
      <DirectorySelectorModal connectionId="box-1" getProjectsClient={async () => projectsClient} />
    );

    try {
      await view.render();
      await expect.element(page.getByText('Dev Box is not connected')).toBeVisible();
      expect(hosts.requestReady).not.toHaveBeenCalled();
      expect(listDirectory).not.toHaveBeenCalled();
      expect(getHostHomeDir).not.toHaveBeenCalled();

      // Background availability check on an idle machine must not hide Connect.
      await act(async () => {
        hosts.setState('box-1', { kind: 'preparing', phase: 'checking', attempt: 1 });
      });
      await expect.element(page.getByText('Dev Box is not connected')).toBeVisible();
      await expect.element(page.getByRole('button', { name: 'Connect' })).toBeVisible();

      // Open Machines dismisses all open modals (including Add Project) and navigates.
      const dismissAllSpy = vi.spyOn(modalStore, 'dismissAll').mockImplementation(() => {});
      await userEvent.click(page.getByRole('button', { name: 'Open Machines' }));
      expect(dismissAllSpy).toHaveBeenCalledWith('navigation');
      expect(mocks.navigate).toHaveBeenCalled();
      dismissAllSpy.mockRestore();

      await userEvent.click(page.getByRole('button', { name: 'Connect' }));
      expect(hosts.requestReady).toHaveBeenCalledWith(
        {
          host: { type: 'remote', id: 'box-1' },
          cause: 'connect',
        },
        expect.anything()
      );

      await act(async () => {
        hosts.setState('box-1', { kind: 'preparing', phase: 'connecting', attempt: 1 });
      });
      await expect.element(page.getByText('Connecting to Dev Box...')).toBeVisible();

      await act(async () => {
        hosts.setState('box-1', { kind: 'ready', generation: 1 });
      });
      await expect.element(page.getByText('projects')).toBeVisible();
      expect(listDirectory).toHaveBeenCalled();
    } finally {
      await view.unmount();
      await hosts.dispose();
    }
  });

  it('keeps failure card stable during background retries and recovers via Retry', async () => {
    const hosts = createMockHostsRuntime({
      'box-1': {
        kind: 'unavailable',
        recovery: 'eligible',
        issue: runtimeHostUnavailable(
          hostRef('remote', 'box-1'),
          'runtime-unavailable',
          'Connection refused'
        ),
      },
    });
    const { projectsClient, listDirectory } = createProjectsClient();
    const view = mount(
      <DirectorySelectorModal connectionId="box-1" getProjectsClient={async () => projectsClient} />
    );

    try {
      await view.render();
      await expect.element(page.getByText('Connection refused', { exact: true })).toBeVisible();
      await expect
        .element(
          page.getByText(
            'Click Retry below, or open Settings → Machines to check the SSH configuration.',
            { exact: true }
          )
        )
        .toBeVisible();
      expect(listDirectory).not.toHaveBeenCalled();

      // Supervisor retrying in the background must not hide the error or action buttons.
      await act(async () => {
        hosts.setState('box-1', { kind: 'preparing', phase: 'connecting', attempt: 2 });
      });
      await expect.element(page.getByText('Connection refused', { exact: true })).toBeVisible();
      await expect.element(page.getByRole('button', { name: 'Retry' })).toBeVisible();
      await expect.element(page.getByRole('button', { name: 'Open Machines' })).toBeVisible();
      // a69b78cf31: a "Retrying…" note flickered on the card with each background attempt.
      expect(page.getByText('Retrying…').query()).toBeNull();

      // Suspending (disconnecting) clears the retained failure so a fresh Connect isn't stuck on Retrying.
      await act(async () => {
        hosts.setState('box-1', { kind: 'suspended', reason: 'user-disconnected' });
      });
      await expect.element(page.getByText('Dev Box is not connected')).toBeVisible();
      await act(async () => {
        hosts.setState('box-1', { kind: 'preparing', phase: 'connecting', attempt: 1 });
      });
      await expect.element(page.getByText('Connecting to Dev Box...')).toBeVisible();

      // Returning to a failure and clicking Retry transitions back to connecting and then ready.
      await act(async () => {
        hosts.setState('box-1', {
          kind: 'unavailable',
          recovery: 'waiting',
          issue: runtimeHostUnavailable(
            hostRef('remote', 'box-1'),
            'runtime-unavailable',
            'Connection refused'
          ),
        });
      });
      await userEvent.click(page.getByRole('button', { name: 'Retry' }));
      expect(hosts.requestReady).toHaveBeenCalledWith(
        {
          host: { type: 'remote', id: 'box-1' },
          cause: 'retry',
        },
        expect.anything()
      );
      await act(async () => {
        hosts.setState('box-1', { kind: 'preparing', phase: 'connecting', attempt: 1 });
      });
      await expect.element(page.getByText('Connecting to Dev Box...')).toBeVisible();

      await act(async () => {
        hosts.setState('box-1', { kind: 'ready', generation: 1 });
      });
      await expect.element(page.getByText('projects')).toBeVisible();
    } finally {
      await view.unmount();
      await hosts.dispose();
    }
  });

  it('lists immediately when ready, supports Back/Forward, single-click select, and Path typing without re-listing', async () => {
    const hosts = createMockHostsRuntime({
      'box-1': { kind: 'ready', generation: 1 },
    });
    const { projectsClient, listDirectory } = createProjectsClient();
    const view = mount(
      <DirectorySelectorModal connectionId="box-1" getProjectsClient={async () => projectsClient} />
    );

    try {
      await view.render();
      await expect.element(page.getByText('projects')).toBeVisible();
      const callsAfterInitialLoad = listDirectory.mock.calls.length;

      // Single click selects without navigating or re-listing.
      await userEvent.click(page.getByText('docs'));
      const pathInput = page.getByPlaceholder('/home/user/project');
      await expect.element(pathInput).toHaveValue('/home/dev/docs');
      expect(listDirectory.mock.calls.length).toBe(callsAfterInitialLoad);

      // Typing in Path triggers no directory listing.
      await userEvent.type(pathInput, '/nested');
      await expect.element(pathInput).toHaveValue('/home/dev/docs/nested');
      expect(listDirectory.mock.calls.length).toBe(callsAfterInitialLoad);

      // Double-click navigates into folder; Back and Forward work.
      await userEvent.dblClick(page.getByText('projects'));
      await expect.element(page.getByText('emdash')).toBeVisible();

      const backButton = page.getByRole('button', { name: 'Back' });
      const forwardButton = page.getByRole('button', { name: 'Forward' });
      await expect.element(backButton).toBeEnabled();
      await userEvent.click(backButton);
      await expect.element(page.getByText('docs')).toBeVisible();
      await expect.element(forwardButton).toBeEnabled();

      await userEvent.click(forwardButton);
      await expect.element(page.getByText('emdash')).toBeVisible();
    } finally {
      await view.unmount();
      await hosts.dispose();
    }
  });
});

describe('AddProjectModal', () => {
  it('enables Create on a ready machine, disables it immediately on switch to an offline machine, and hides hint until availability is known', async () => {
    const hosts = createMockHostsRuntime({
      'box-1': { kind: 'ready', generation: 1 },
      'box-2': { kind: 'unavailable', recovery: 'eligible' },
    });
    const view = mount(<AddProjectModal strategy="ssh" mode="pick" connectionId="box-1" />);

    try {
      await view.render();
      const createButton = page.getByRole('button', { name: /^Create(?! Repository)/ });
      // Pick a valid remote directory so Create is enabled on the ready machine.
      await userEvent.click(page.getByRole('button', { name: /Select a directory/i }));
      await expect.element(createButton).toBeEnabled();

      // Already connected machine shows no connect-hint banner in the rendered dialog.
      expect(
        document.body.textContent?.includes('Click Choose in the directory field to connect')
      ).toBe(false);

      // Switch to offline machine via LocationSelector.
      await userEvent.click(page.getByRole('button', { name: 'Project location' }));
      await userEvent.hover(page.getByRole('menuitem', { name: /Dev Box/i }));
      await userEvent.click(page.getByRole('menuitem', { name: /Offline Box/i }));

      await expect.element(createButton).toBeDisabled();
      await expect
        .element(page.getByRole('status'))
        .toHaveTextContent('Click Choose in the directory field to connect');
      expect(hosts.requestReady).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
      await hosts.dispose();
    }
  });
});

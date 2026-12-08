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
  startProjectCreation: vi.fn(),
  removeUnregisteredProject: vi.fn(),
  chooseDirectory: vi.fn(),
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

vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  getHostClient: async () => ({ openSelectDirectoryDialog: mocks.chooseDirectory }),
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectManagerStore: () => ({
    startProjectCreation: mocks.startProjectCreation,
    removeUnregisteredProject: mocks.removeUnregisteredProject,
  }),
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
  it.each([
    { tracked: true, toggle: false, custom: false },
    { tracked: false, toggle: false, custom: false },
    { tracked: true, toggle: true, custom: true },
    { tracked: false, toggle: true, custom: false },
    { tracked: null, toggle: false, custom: false },
    { tracked: null, toggle: true, custom: false },
  ])(
    'submits the path and name shown for $tracked tracked, toggle=$toggle',
    async ({ tracked, toggle, custom }) => {
      const root = 'C:\\work\\repo';
      const picked = `${root}\\sub`;
      mocks.inspectProjectPath.mockResolvedValue({
        isDirectory: true,
        isGitRepo: true,
        enclosingRepository: { path: root, hasTrackedFiles: tracked },
      });
      mocks.startProjectCreation.mockResolvedValue({ kind: 'existing', projectId: 'created' });
      mocks.chooseDirectory.mockResolvedValue(picked);
      const view = mount(<AddProjectModal />);
      try {
        await view.render();
        await act(async () => page.getByRole('button', { name: /Select a directory/i }).click());
        await expect
          .element(page.getByRole('alert'))
          .toHaveTextContent(`The folder ${picked} is inside the Git repository at ${root}.`);
        const toggleInit = page.getByRole('switch', { name: 'Initialize git repository' });
        const defaultInit = tracked === false;
        await expect.element(toggleInit).toHaveAttribute('aria-checked', String(defaultInit));
        await expect
          .element(page.getByRole('button', { name: defaultInit ? picked : root, exact: true }))
          .toBeVisible();
        const name = page.getByRole('textbox');
        await expect.element(name).toHaveAttribute('placeholder', defaultInit ? 'sub' : 'repo');
        if (custom) await act(async () => name.fill('My project'));
        if (toggle)
          await act(async () =>
            page.getByText('Initialize git repository', { exact: true }).click()
          );
        const init = toggle ? !defaultInit : defaultInit;
        const path = init ? picked : root;
        await expect.element(page.getByRole('button', { name: path, exact: true })).toBeVisible();
        await expect.element(name).toHaveAttribute('placeholder', init ? 'sub' : 'repo');
        await expect
          .element(page.getByRole('alert'))
          .toHaveTextContent(
            init
              ? 'Create will initialize a Git repository in the selected folder and open it as a separate project.'
              : 'Create will open the enclosing repository as the project.'
          );
        const warning =
          'Files already tracked by the enclosing repository will stay tracked there.';
        expect(page.getByRole('alert').element().textContent?.includes(warning)).toBe(
          init && tracked === true
        );
        const create = page.getByRole('button', { name: /^Create(?! Repository)/ });
        await expect.element(create).toBeEnabled();
        expect(mocks.inspectProjectPath).toHaveBeenCalledTimes(1);
        await act(async () => create.click());
        expect(mocks.startProjectCreation).toHaveBeenCalledExactlyOnceWith(
          { type: 'local' },
          expect.objectContaining({
            path,
            name: custom ? 'My project' : init ? 'sub' : 'repo',
            initGitRepository: init,
          }),
          expect.anything()
        );
      } finally {
        await view.unmount();
      }
    }
  );

  it('returns to the inspected default and keeps the error when nested initialization itself fails', async () => {
    mocks.inspectProjectPath.mockResolvedValue({
      isDirectory: true,
      isGitRepo: true,
      enclosingRepository: { path: '/repo', hasTrackedFiles: true },
    });
    mocks.startProjectCreation.mockImplementation(async (_type, _data, { id }) => ({
      kind: 'creating',
      projectId: id,
      completion: Promise.resolve({
        success: false,
        error: { type: 'init-failed', message: 'git init: permission denied' },
      }),
    }));
    const view = mount(<AddProjectModal initialPath="/repo/sub" />);
    try {
      await view.render();
      const create = page.getByRole('button', { name: /^Create(?! Repository)/ });
      await expect.element(create).toBeEnabled();
      await act(async () => page.getByText('Initialize git repository', { exact: true }).click());
      await act(async () => create.click());
      await expect
        .element(page.getByRole('alert'))
        .toHaveTextContent('Could not add project: git init: permission denied');
      expect(mocks.removeUnregisteredProject).toHaveBeenCalledExactlyOnceWith(
        mocks.startProjectCreation.mock.calls[0][2].id
      );
      expect(mocks.modalDismiss).not.toHaveBeenCalled();
      expect(mocks.navigate).not.toHaveBeenCalled();
      await expect.element(page.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
      await expect.element(page.getByRole('button', { name: '/repo', exact: true })).toBeVisible();
      expect(mocks.inspectProjectPath).toHaveBeenCalledTimes(2);
      await expect.element(create).toBeEnabled();
    } finally {
      await view.unmount();
    }
  });

  it.each(['repository root', 'deleted folder', 'claimed project'])(
    'refreshes the picked folder after registration fails: %s',
    async (outcome) => {
      const path = '/repo/sub';
      mocks.inspectProjectPath
        .mockResolvedValueOnce({
          isDirectory: true,
          isGitRepo: true,
          enclosingRepository: { path: '/repo', hasTrackedFiles: false },
        })
        .mockResolvedValue({
          isDirectory: outcome !== 'deleted folder',
          isGitRepo: outcome !== 'deleted folder',
          existingProject:
            outcome === 'claimed project' ? { id: 'existing', name: 'Other project' } : undefined,
        });
      mocks.startProjectCreation
        .mockResolvedValueOnce({
          kind: 'creating',
          projectId: 'attempt',
          completion: Promise.resolve({
            success: false,
            error: { type: 'registration-failed', message: 'Could not save this project.' },
          }),
        })
        .mockResolvedValue({ kind: 'existing', projectId: 'saved' });
      const view = mount(<AddProjectModal initialPath={path} />);
      try {
        await view.render();
        const create = page.getByRole('button', { name: /^Create(?! Repository)/ });
        await expect.element(create).toBeEnabled();
        await act(async () => create.click());
        await expect
          .element(page.getByRole('alert'))
          .toHaveTextContent('Could not save this project.');
        expect(mocks.inspectProjectPath.mock.calls).toEqual(
          Array(2).fill([{ type: 'local', path, includeTrackedFiles: true }])
        );
        await expect
          .element(page.getByRole('alert'))
          .not.toHaveTextContent('inside the Git repository');
        expect(page.getByRole('switch').query()).toBeNull();
        await expect.element(page.getByRole('button', { name: path, exact: true })).toBeVisible();
        if (outcome === 'deleted folder') {
          await expect.element(create).toBeDisabled();
        } else if (outcome === 'claimed project') {
          await act(async () => page.getByRole('button', { name: 'Go to project' }).click());
          expect(mocks.navigate).toHaveBeenCalledWith(
            expect.objectContaining({ params: { projectId: 'existing' } })
          );
          expect(mocks.startProjectCreation).toHaveBeenCalledOnce();
        } else {
          await act(async () => create.click());
          expect(
            mocks.startProjectCreation.mock.calls.map(([, data]) => [
              data.path,
              data.initGitRepository,
            ])
          ).toEqual([
            [path, true],
            [path, false],
          ]);
        }
      } finally {
        await view.unmount();
      }
    }
  );

  it('identifies an existing enclosing project on the selected machine and goes to it without creating', async () => {
    const hosts = createMockHostsRuntime({ 'box-1': { kind: 'ready', generation: 1 } });
    mocks.inspectProjectPath.mockResolvedValue({
      isDirectory: true,
      isGitRepo: true,
      enclosingRepository: {
        path: '/srv/repo',
        hasTrackedFiles: true,
        project: { id: 'p', name: 'Work' },
      },
    });
    const view = mount(
      <AddProjectModal strategy="ssh" connectionId="box-1" initialPath="/srv/repo/sub" />
    );
    try {
      await view.render();
      await expect
        .element(page.getByRole('alert'))
        .toHaveTextContent('The enclosing repository is already a project: Work.');
      expect(mocks.inspectProjectPath).toHaveBeenCalledWith({
        type: 'ssh',
        connectionId: 'box-1',
        path: '/srv/repo/sub',
        includeTrackedFiles: true,
      });
      const toggle = page.getByText('Initialize git repository', { exact: true });
      await act(async () => toggle.click());
      await expect
        .element(page.getByRole('button', { name: /^Create(?! Repository)/ }))
        .toBeEnabled();
      await act(async () => toggle.click());
      await act(async () => page.getByRole('button', { name: /Go to project/ }).click());
      expect(mocks.startProjectCreation).not.toHaveBeenCalled();
      expect(mocks.navigate).toHaveBeenCalledWith(
        expect.objectContaining({ params: { projectId: 'p' } })
      );
    } finally {
      await view.unmount();
      await hosts.dispose();
    }
  });

  it('names the existing project when its repository root is picked again', async () => {
    mocks.inspectProjectPath.mockResolvedValue({
      isDirectory: true,
      isGitRepo: true,
      existingProject: { id: 'existing', name: 'My project' },
    });
    const view = mount(<AddProjectModal initialPath="/work/repo" />);
    try {
      await view.render();
      await expect
        .element(page.getByRole('alert'))
        .toHaveTextContent('This folder is already a project: My project.');
      expect(page.getByRole('switch').query()).toBeNull();
      await act(async () => page.getByRole('button', { name: /Go to project/ }).click());
      expect(mocks.startProjectCreation).not.toHaveBeenCalled();
      expect(mocks.navigate).toHaveBeenCalledWith(
        expect.objectContaining({ params: { projectId: 'existing' } })
      );
    } finally {
      await view.unmount();
    }
  });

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

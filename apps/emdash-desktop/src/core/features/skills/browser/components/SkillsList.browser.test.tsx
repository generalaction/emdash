import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import type { CatalogIndex, CatalogSkill } from '@emdash/core/primitives/skills/api';
import { toast } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { SkillsList } from './SkillsList';
import { useSkills } from './useSkills';

// The real list and hook over a fake host: `folders` is what is installed, `remove` deletes from it.
const fake = vi.hoisted(() => {
  let folders: CatalogSkill[] = [];
  const listeners = new Set<() => void>();
  return {
    get: () => folders,
    set: (next: CatalogSkill[]) => {
      folders = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    openModal: vi.fn(),
    remove: vi.fn(),
  };
});
vi.mock('../live-model-hooks', () => ({
  useInstalledSkillsLiveModel: () => ({
    data: useSyncExternalStore(fake.subscribe, fake.get),
    isLoading: false,
  }),
}));
vi.mock('../client', () => ({ getSkillsClient: async () => ({ remove: fake.remove }) }));
vi.mock('@core/features/catalog/api/browser/client', () => ({
  getCatalogClient: async () => ({
    getSkillsCatalog: async () => ({ success: true, data: catalog }),
  }),
}));
vi.mock('@core/primitives/telemetry/browser/telemetry-client', () => ({
  captureTelemetry: () => {},
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: (id: string) => (args: unknown) => fake.openModal(id, args),
}));
vi.mock('./SkillIconRenderer', () => ({ SkillIconRenderer: () => null }));

const catalog: CatalogIndex = {
  version: 2,
  lastUpdated: '2026-01-01T00:00:00.000Z',
  skills: [
    {
      id: 'orbit',
      displayName: 'Orbit',
      description: 'Catalog skill',
      source: 'openai',
      frontmatter: { name: 'orbit', description: 'Catalog skill' },
      installed: false,
    },
  ],
};
const HASHED = 'skillssh-acme-tools-orbit-a0771ab7';

/** An installed folder as the skills runtime lists it; Skills.sh installs keep the bare skill id. */
function installed(folder: string, displayName: string): CatalogSkill {
  return {
    ...catalog.skills[0]!,
    installId: folder,
    displayName,
    source: folder === 'orbit' ? 'local' : 'skillssh',
    skillMdContent: '# Orbit',
    installed: true,
    localPath: `/home/ada/.agentskills/${folder}`,
  };
}
const bare = installed('orbit', 'Bare Orbit');
const hashed = installed(HASHED, 'Acme Orbit');

function Skills({ host }: { host: HostRef }) {
  return <SkillsList skills={useSkills({ host })} />;
}

describe('SkillsList uninstall', () => {
  let confirm: (confirmed: boolean) => void;
  let toastError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fake.openModal.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          confirm = (success) => resolve({ success });
        })
    );
    fake.remove.mockReset().mockImplementation(async ({ name }: { name: string }) => {
      fake.set(fake.get().filter((skill) => skill.installId !== name));
      return { success: true, data: { skills: fake.get() } };
    });
    toastError = vi.spyOn(toast, 'error').mockReturnValue('error');
  });
  afterEach(async () => {
    await cleanup();
    toastError.mockRestore();
  });

  async function show(folders: CatalogSkill[]) {
    fake.set(folders);
    const queryClient = new QueryClient();
    const ui = (host: HostRef) => (
      <QueryClientProvider client={queryClient}>
        <Skills host={host} />
      </QueryClientProvider>
    );
    const view = await render(ui(LOCAL_HOST_REF));
    return { ...view, showHost: (host: HostRef) => view.rerender(ui(host)) };
  }

  /** Clicks the trash button on the card titled `title` and waits for the confirmation. */
  async function clickUninstall(container: Element, title: string) {
    const card = await vi.waitFor(() => {
      const found = [...container.querySelectorAll('[role="button"]')].find(
        (element) => element.querySelector('h3')?.textContent === title
      );
      expect(found).toBeDefined();
      return found!;
    });
    card.querySelector('button')!.click();
    await vi.waitFor(() =>
      expect(fake.openModal).toHaveBeenCalledExactlyOnceWith(
        'confirmActionModal',
        expect.objectContaining({ description: expect.stringContaining(`"${title}"`) })
      )
    );
  }

  const expectRefused = async (title: string) => {
    await vi.waitFor(() =>
      expect(toastError).toHaveBeenCalledExactlyOnceWith('Uninstall failed', {
        description: `"${title}" has changed or is no longer installed. Nothing was removed.`,
      })
    );
    expect(fake.remove).not.toHaveBeenCalled();
  };

  it.each([
    ['a Skills.sh install that shares a catalog id', [hashed], hashed],
    ['the bare folder next to a Skills.sh install', [bare, hashed], bare],
    ['the Skills.sh install next to a bare folder', [bare, hashed], hashed],
  ])('removes only the folder of %s', async (_, folders, clicked) => {
    const { container } = await show(folders);
    await clickUninstall(container, clicked.displayName);
    confirm(true);

    await vi.waitFor(() =>
      expect(fake.remove).toHaveBeenCalledExactlyOnceWith({
        host: LOCAL_HOST_REF,
        name: clicked.installId,
      })
    );
    expect(fake.get()).toEqual(folders.filter((folder) => folder !== clicked));
  });

  it('removes the confirmed folder when another install takes its id meanwhile', async () => {
    const { container } = await show([bare]);
    await clickUninstall(container, 'Bare Orbit');
    fake.set([hashed, bare]);
    await vi.waitFor(() => expect(container.textContent).toContain('Acme Orbit'));
    confirm(true);

    await vi.waitFor(() => expect(fake.get()).toEqual([hashed]));
    expect(fake.remove).toHaveBeenCalledExactlyOnceWith({ host: LOCAL_HOST_REF, name: 'orbit' });
  });

  it('removes nothing when only another install with the id is left', async () => {
    const { container } = await show([bare]);
    await clickUninstall(container, 'Bare Orbit');
    fake.set([hashed]);
    await vi.waitFor(() => expect(container.textContent).not.toContain('Bare Orbit'));
    confirm(true);

    await expectRefused('Bare Orbit');
    expect(fake.get()).toEqual([hashed]);
  });

  it('removes nothing when the list switched to another host meanwhile', async () => {
    const { container, showHost } = await show([bare]);
    await clickUninstall(container, 'Bare Orbit');
    await showHost(hostRef('remote', 'ssh-1'));
    confirm(true);

    await expectRefused('Bare Orbit');
  });

  it('removes nothing when the confirmation is dismissed', async () => {
    const { container } = await show([bare]);
    await clickUninstall(container, 'Bare Orbit');
    confirm(false);

    await new Promise((resolve) => setTimeout(resolve));
    expect(fake.remove).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });
});

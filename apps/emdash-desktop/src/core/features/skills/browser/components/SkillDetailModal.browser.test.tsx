import type { CatalogSkill } from '@emdash/core/primitives/skills/api';
import { Dialog } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { SkillDetailModal } from './SkillDetailModal';

const mocks = vi.hoisted(() => ({ getSkillContent: vi.fn(), dismiss: vi.fn() }));
vi.mock('@core/features/catalog/api/browser/client', () => ({
  getCatalogClient: async () => ({ getSkillContent: mocks.getSkillContent }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({ dismiss: mocks.dismiss }),
}));
vi.mock('@core/primitives/modals/react/use-close-guard', () => ({ useCloseGuard: () => {} }));
vi.mock('./SkillIconRenderer', () => ({ SkillIconRenderer: () => null }));

const catalogSkill: CatalogSkill = {
  id: 'linear',
  displayName: 'Linear (catalog)',
  description: 'Catalog description',
  source: 'openai',
  frontmatter: { name: 'linear', description: 'Catalog description' },
  installed: false,
};
const remoteSkill = { ...catalogSkill, skillMdContent: '# Remote content' };
const installedSkill: CatalogSkill = {
  ...catalogSkill,
  displayName: 'Linear (local)',
  installId: 'skillssh-acme-tools-linear-a0771ab7',
  localPath: '/skills/skillssh-acme-tools-linear-a0771ab7',
  skillMdContent: '# Local content',
  installed: true,
};

const button = (name: 'Uninstall' | 'Open') => page.getByRole('button', { name, exact: true });
// Its accessible name also holds the keyboard shortcut.
const installButton = () => page.getByRole('button', { name: /^Install/ });

async function renderModal(skill: CatalogSkill, queryClient = new QueryClient()) {
  const props = {
    onInstall: vi.fn(async () => true),
    onUninstall: vi.fn(async () => true),
    onOpenTerminal: vi.fn(),
  };
  await render(
    <QueryClientProvider client={queryClient}>
      <Dialog.Root open>
        <SkillDetailModal skill={skill} {...props} />
      </Dialog.Root>
    </QueryClientProvider>
  );
  return props;
}

beforeEach(() => {
  mocks.dismiss.mockReset();
  mocks.getSkillContent.mockReset().mockResolvedValue({ success: true, data: remoteSkill });
});
afterEach(async () => {
  await cleanup();
});

describe('SkillDetailModal', () => {
  it('keeps an installed skill installed when the catalog entry is already cached', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['skills', 'detail', 'linear'], remoteSkill);
    const { onOpenTerminal, onUninstall } = await renderModal(installedSkill, queryClient);

    await expect.element(page.getByText('Linear (local)')).toBeVisible();
    await expect.element(page.getByText('Local content')).toBeVisible();
    await expect.element(installButton()).not.toBeInTheDocument();
    expect(mocks.getSkillContent).not.toHaveBeenCalled();

    await button('Open').click();
    expect(onOpenTerminal).toHaveBeenCalledExactlyOnceWith(installedSkill.localPath);

    await button('Uninstall').click();
    expect(onUninstall).toHaveBeenCalledExactlyOnceWith(installedSkill);
    await vi.waitFor(() => expect(mocks.dismiss).toHaveBeenCalledOnce());
  });

  it('loads the content of a skill that is not installed and offers Install', async () => {
    const { onInstall } = await renderModal(catalogSkill);

    await expect.element(page.getByText('Remote content')).toBeVisible();
    expect(mocks.getSkillContent).toHaveBeenCalledExactlyOnceWith({ skillId: 'linear' });
    await expect.element(button('Uninstall')).not.toBeInTheDocument();
    await expect.element(button('Open')).not.toBeInTheDocument();

    await installButton().click();
    expect(onInstall).toHaveBeenCalledExactlyOnceWith('linear');
  });
});

import { mergeSkillsInstalledState, type CatalogSkill } from '@emdash/core/primitives/skills/api';
import { ok } from '@emdash/shared';
import { Dialog } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import type { CatalogClient } from '@core/features/catalog/api/browser/client';
import { ModalHostTestProvider, type ModalHostController } from '@core/primitives/modals/react';
import { ThemeProvider } from '@core/primitives/theme/browser';
import { SkillDetailModal } from './SkillDetailModal';

const catalogClient = vi.hoisted(() => ({
  getSkillContent: vi.fn<CatalogClient['getSkillContent']>(),
}));
vi.mock('@core/features/catalog/api/browser/client', () => ({
  getCatalogClient: async () => catalogClient,
}));

// What the catalog returns for a skill: never installed, with the upstream SKILL.md.
const catalogSkill: CatalogSkill = {
  id: 'linear',
  displayName: 'Linear',
  description: 'Manage Linear issues',
  source: 'openai',
  frontmatter: { name: 'linear', description: 'Manage Linear issues' },
  installed: false,
};
const catalogDetail: CatalogSkill = {
  ...catalogSkill,
  skillMdContent: '---\nname: linear\n---\nUpstream body',
};

// The same skill as the skills list passes it to the dialog once it is installed.
const [installedSkill] = mergeSkillsInstalledState(
  { version: 1, lastUpdated: new Date(0).toISOString(), skills: [catalogSkill] },
  [
    {
      id: 'linear',
      installId: 'linear',
      displayName: 'linear',
      description: '',
      source: 'local',
      skillMdContent: '---\nname: linear\n---\nLocal body',
      frontmatter: { name: 'linear', description: '' },
      installed: true,
      localPath: '/home/ada/.agentskills/linear',
    },
  ]
).skills;

const controller: ModalHostController = {
  complete: () => {},
  dismiss: () => {},
  setCloseGuard: () => {},
  hasActiveCloseGuard: false,
  isClosing: () => false,
};

let queryClient: QueryClient;

beforeEach(() => {
  vi.clearAllMocks();
  catalogClient.getSkillContent.mockResolvedValue(ok(catalogDetail));
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

function renderDetail(skill: CatalogSkill) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider theme="emlight" onThemeChange={() => {}}>
        <Dialog.Root open>
          <ModalHostTestProvider id="skillDetailModal" controller={controller}>
            <SkillDetailModal
              skill={skill}
              onInstall={async () => true}
              onUninstall={async () => true}
              onOpenTerminal={() => {}}
            />
          </ModalHostTestProvider>
        </Dialog.Root>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

/** Waits for a detail query started on mount, and for the dialog to render its result. */
async function detailQuerySettled() {
  await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
  // TanStack Query notifies its observers on a zero timeout.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

type DetailView = Awaited<ReturnType<typeof renderDetail>>;

// The Install button's accessible name also carries its shortcut hint.
const INSTALL = /^Install/;

function button(view: DetailView, name: string | RegExp) {
  return view.getByRole('button', { name, exact: true });
}

async function expectInstalledCopy(view: DetailView) {
  await expect.element(button(view, 'Uninstall')).toBeInTheDocument();
  await expect.element(button(view, 'Open')).toBeInTheDocument();
  await expect.element(button(view, INSTALL)).not.toBeInTheDocument();
  await expect.element(view.getByText('Local body')).toBeInTheDocument();
  await expect.element(view.getByText('Upstream body')).not.toBeInTheDocument();
}

it('shows an installed catalog skill from its local copy, without asking the catalog', async () => {
  const view = await renderDetail(installedSkill);
  await detailQuerySettled();

  await expectInstalledCopy(view);
  expect(catalogClient.getSkillContent).not.toHaveBeenCalled();
});

it('ignores catalog detail cached for an installed skill', async () => {
  // Installing from the dialog leaves this behind: useSkills clears the detail queries, and the
  // closing dialog fetches its detail again.
  queryClient.setQueryData(['skills', 'detail', catalogSkill.id], catalogDetail);

  const view = await renderDetail(installedSkill);
  await detailQuerySettled();

  await expectInstalledCopy(view);
});

it('loads catalog detail for a skill that is not installed', async () => {
  const view = await renderDetail(catalogSkill);

  await expect.element(view.getByText('Upstream body')).toBeInTheDocument();
  await expect.element(button(view, INSTALL)).toBeInTheDocument();
  await expect.element(button(view, 'Uninstall')).not.toBeInTheDocument();
  expect(catalogClient.getSkillContent).toHaveBeenCalledWith({ skillId: catalogSkill.id });
});

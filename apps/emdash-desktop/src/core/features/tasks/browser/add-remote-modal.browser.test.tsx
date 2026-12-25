import '@emdash/ui/style.css';
import { ok } from '@emdash/shared';
import { Dialog } from '@emdash/ui/react/primitives';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ProviderAccountSummary } from '@core/primitives/provider-accounts/api';

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  save: vi.fn(),
  accounts: {} as Record<string, unknown[]>,
  addRemote: vi.fn(),
  fetchRemote: vi.fn(),
  publishCurrentBranch: vi.fn(),
}));

vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({ complete: mocks.complete }),
  useOpenModal: () => vi.fn(),
}));
vi.mock('@core/primitives/modals/react/use-close-guard', () => ({ useCloseGuard: () => {} }));
vi.mock('@core/primitives/keybindings/browser/shortcut', () => ({ BoundShortcut: () => null }));
vi.mock('@core/features/integrations/api/browser/use-provider-accounts', () => ({
  useAccounts: (providerId: string) => ({ data: mocks.accounts[providerId] ?? [] }),
}));
// The project's own account is the default one of the provider.
vi.mock('@core/features/integrations/api/browser/use-project-account', () => ({
  useProjectAccount: (_projectId: string, providerId: string) => ({
    value: mocks.accounts[providerId]?.[0] ?? null,
    provenance: { kind: 'inferred', source: 'default-account' },
  }),
}));
vi.mock('@core/features/repository/api/browser/use-repository-owner-select', () => ({
  useRepositoryOwnerSelect: () => ({
    owners: [],
    owner: null,
    isLoading: false,
    errorMessage: null,
    handleOwnerChange: () => {},
  }),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectSettingsStore: () => ({ save: mocks.save }),
}));
vi.mock('@core/features/projects/contributions/browser/settings-provenance', () => ({
  BrokenSettingNotice: () => null,
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => ({
    effectiveGitSettings: { pushRemote: null },
    addRemote: mocks.addRemote,
    removeRemote: async () => ok(undefined),
    fetchRemote: mocks.fetchRemote,
    refreshLocal: () => {},
    refreshRemote: () => {},
  }),
  getGitCheckoutStore: () => ({ publishCurrentBranch: mocks.publishCurrentBranch }),
}));

import { AddRemoteModal } from './add-remote-modal';

const account = (providerId: string, name: string, host: string): ProviderAccountSummary => ({
  providerId,
  accountId: `${providerId}:${name}`,
  displayName: name,
  host,
  isDefault: false,
});

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('AddRemoteModal, Link Existing', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.accounts = {
      github: [
        account('github', 'account-a', 'github.com'),
        account('github', 'account-b', 'github.com'),
      ],
      gitlab: [account('gitlab', 'account-l', 'gitlab.com')],
    };
    mocks.addRemote.mockResolvedValue(ok(undefined));
    mocks.fetchRemote.mockResolvedValue(ok(undefined));
    mocks.publishCurrentBranch.mockResolvedValue(ok(undefined));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root.render(
        <Dialog.Root open>
          <Dialog.Content>
            <AddRemoteModal projectId="project-1" projectName="repo" workspaceId="workspace-1" />
          </Dialog.Content>
        </Dialog.Root>
      )
    );
    await page.getByRole('button', { name: 'Link Existing' }).click();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  const urlField = () => page.getByPlaceholder('https://git.example.com/owner/repo.git');
  const strip = () => page.getByTestId('provider-identity-strip');

  async function pick(name: string) {
    await strip().getByRole('button', { name: 'Change' }).click();
    await page.getByRole('button', { name }).click();
  }

  it('link tab uses the picked account without remember', async () => {
    await userEvent.fill(urlField(), 'https://github.com/acme/repo.git');
    await pick('account-b');
    await expect.element(strip()).toHaveTextContent('account-b');
    await page.getByRole('button', { name: 'Link & Publish' }).click();
    await vi.waitFor(() => expect(mocks.complete).toHaveBeenCalled());

    const picked = { providerId: 'github', accountId: 'github:account-b' };
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.fetchRemote).toHaveBeenCalledWith(picked, { remote: 'origin' });
    expect(mocks.publishCurrentBranch).toHaveBeenCalledWith(picked, { remote: 'origin' });
  });

  it('offers the accounts of the pasted URL, not of the Create tab provider', async () => {
    await userEvent.fill(urlField(), 'https://gitlab.com/acme/repo.git');
    await expect.element(strip()).toHaveTextContent('account-l');
  });

  it('does not use a picked account on another host', async () => {
    await userEvent.fill(urlField(), 'https://github.com/acme/repo.git');
    await pick('account-b');
    await userEvent.fill(urlField(), 'https://git.example.com/acme/repo.git');
    await expect.element(strip()).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Link & Publish' }).click();
    await vi.waitFor(() => expect(mocks.complete).toHaveBeenCalled());

    expect(mocks.fetchRemote).toHaveBeenCalledWith(undefined, { remote: 'origin' });
    expect(mocks.publishCurrentBranch).toHaveBeenCalledWith(undefined, { remote: 'origin' });
  });
});

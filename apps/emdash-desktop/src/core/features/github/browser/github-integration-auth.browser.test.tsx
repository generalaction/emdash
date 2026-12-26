import '@emdash/ui/style.css';
import { Dialog, Toaster } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import type { IntegrationProviderDescriptor } from '@core/features/integrations/api/contract';
import { GitHubIntegrationAuth } from './github-integration-auth';

const mocks = vi.hoisted(() => ({
  getGithubClient: vi.fn(),
  importCliAccounts: vi.fn(),
}));

vi.mock('@core/features/github/api/browser/client', () => ({
  getGithubClient: mocks.getGithubClient,
}));
vi.mock('@core/features/account/api/browser/useAccount', () => ({
  useAccountSession: () => ({ data: { isSignedIn: false, hasAccount: false } }),
  useAccountSignIn: () => ({ mutateAsync: vi.fn() }),
  useAccountLinkProvider: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@core/features/integrations/browser/device-sign-in', () => ({
  DeviceSignIn: () => null,
}));
vi.mock('@core/features/integrations/browser/integration-setup-modal', () => ({
  IntegrationSetupForm: () => null,
}));

afterEach(async () => {
  await cleanup();
});

async function renderAuth() {
  mocks.getGithubClient.mockResolvedValue({ importCliAccounts: mocks.importCliAccounts });
  const onSuccess = vi.fn();
  const metadata = {
    id: 'github',
    name: 'GitHub',
    auth: { methods: [{ kind: 'cli-import', cli: 'gh' }] },
  } as unknown as IntegrationProviderDescriptor;
  await render(
    <QueryClientProvider client={new QueryClient()}>
      <Dialog.Root open>
        <Dialog.Content>
          <GitHubIntegrationAuth metadata={metadata} onSuccess={onSuccess} onClose={vi.fn()} />
        </Dialog.Content>
      </Dialog.Root>
      <Toaster />
    </QueryClientProvider>
  );

  return { onSuccess, importButton: page.getByRole('button', { name: 'Import from GitHub CLI' }) };
}

it('shows an error when the CLI import rejects', async () => {
  mocks.importCliAccounts.mockRejectedValue(new Error('connection closed'));
  const { onSuccess, importButton } = await renderAuth();
  await importButton.click();

  await expect.element(page.getByRole('alert')).toHaveTextContent('connection closed');
  await expect.element(importButton).toBeEnabled();
  expect(onSuccess).not.toHaveBeenCalled();
});

it('warns when only some CLI accounts were imported', async () => {
  const warning = '1 GitHub CLI account could not be verified.';
  mocks.importCliAccounts.mockResolvedValue({
    success: true,
    importedAccountIds: ['github.com:42'],
    warning,
  });
  const { onSuccess, importButton } = await renderAuth();
  await importButton.click();

  await expect
    .element(page.getByText('Some GitHub CLI accounts were not imported'))
    .toBeInTheDocument();
  await expect.element(page.getByText(warning)).toBeInTheDocument();
  expect(onSuccess).toHaveBeenCalledTimes(1);
});

it('disables the CLI import button while the real mutation is pending', async () => {
  let resolveImport!: (value: { success: true; importedAccountIds: string[] }) => void;
  mocks.importCliAccounts.mockReturnValue(
    new Promise<{ success: true; importedAccountIds: string[] }>((resolve) => {
      resolveImport = resolve;
    })
  );
  await renderAuth();

  await page.getByRole('button', { name: 'Import from GitHub CLI' }).click();
  await expect
    .element(page.getByRole('button', { name: 'Checking GitHub CLI accounts' }))
    .toBeDisabled();

  resolveImport({ success: true, importedAccountIds: ['github.com:42'] });
  await expect.element(page.getByRole('button', { name: 'Import from GitHub CLI' })).toBeEnabled();
});

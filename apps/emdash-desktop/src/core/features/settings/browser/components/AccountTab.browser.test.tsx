import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { AccountTab } from './AccountTab';

const mocks = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), warning: vi.fn() }),
  getSession: vi.fn(),
  signIn: vi.fn(),
}));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useToast: () => ({ toast: mocks.toast }),
}));
vi.mock('@core/features/account/api/browser/client', () => ({
  getAccountClient: async () => ({
    getSession: mocks.getSession,
    signIn: mocks.signIn,
    checkHealth: async () => true,
  }),
}));
vi.mock('@core/features/integrations/api/browser/use-provider-accounts', () => ({
  invalidateProviderAccountState: async () => undefined,
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => vi.fn() }));

const user = { userId: 'u1', username: 'ada', avatarUrl: '', email: '' };

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  await cleanup();
});

async function renderTab() {
  const queryClient = new QueryClient();
  await render(
    <QueryClientProvider client={queryClient}>
      <AccountTab />
    </QueryClientProvider>
  );
  return queryClient;
}

it('offers a retry next to the known account when a later session read fails', async () => {
  mocks.getSession.mockResolvedValue({ user, isSignedIn: true, hasAccount: true });
  const queryClient = await renderTab();
  await expect.element(page.getByText('ada')).toBeVisible();

  mocks.getSession.mockRejectedValue(new Error('database locked'));
  void queryClient.invalidateQueries();

  const retry = page.getByRole('button', { name: 'Try again' });
  await expect.element(retry, { timeout: 5_000 }).toBeVisible();
  await expect.element(page.getByText('ada')).toBeVisible();

  mocks.getSession.mockResolvedValue({ user, isSignedIn: true, hasAccount: true });
  await retry.click();
  await expect.element(retry).not.toBeInTheDocument();
  await expect.element(page.getByText('ada')).toBeVisible();
});

it('offers a retry instead of account creation when the session cannot be read', async () => {
  mocks.getSession.mockRejectedValue(new Error('database locked'));
  await renderTab();

  const retry = page.getByRole('button', { name: 'Try again' });
  await expect.element(retry, { timeout: 5_000 }).toBeVisible();
  await expect.element(page.getByText('Create Account')).not.toBeInTheDocument();

  mocks.getSession.mockResolvedValue({ user, isSignedIn: true, hasAccount: true });
  await retry.click();
  await expect.element(page.getByText('ada')).toBeVisible();
});

it('warns when sign-in succeeded but GitHub was not connected', async () => {
  mocks.getSession.mockResolvedValue({ user: null, isSignedIn: false, hasAccount: false });
  mocks.signIn.mockResolvedValue({
    success: true,
    user,
    providerTokenWarning: 'secure storage failed',
  });
  await renderTab();

  await page.getByRole('button', { name: 'Create Account' }).click();

  await expect
    .poll(() => mocks.toast.warning.mock.calls)
    .toEqual([
      ['Signed in, but GitHub was not connected', { description: 'secure storage failed' }],
    ]);
  expect(mocks.toast.error).not.toHaveBeenCalled();
});

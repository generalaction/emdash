import { toast } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { AccountTab } from './AccountTab';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock('@core/features/account/api/browser/client', () => ({
  getAccountClient: async () => ({
    getSession: mocks.getSession,
    signIn: mocks.signIn,
    signOut: mocks.signOut,
    checkHealth: async () => true,
  }),
}));
vi.mock('@core/features/integrations/api/browser/use-provider-accounts', () => ({
  invalidateProviderAccountState: async () => undefined,
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: () => async () => ({ success: true }),
}));

let toastError: MockInstance<typeof toast.error>;
let toastWarning: MockInstance<typeof toast.warning>;

const user = { userId: 'u1', username: 'ada', avatarUrl: '', email: '' };

beforeEach(() => {
  vi.clearAllMocks();
  toastError = vi.spyOn(toast, 'error');
  toastWarning = vi.spyOn(toast, 'warning');
});

afterEach(async () => {
  toastError.mockRestore();
  toastWarning.mockRestore();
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
    .poll(() => toastWarning.mock.calls)
    .toEqual([
      ['Signed in, but GitHub was not connected', { description: 'secure storage failed' }],
    ]);
  expect(toastError).not.toHaveBeenCalled();
});

async function signOut() {
  mocks.getSession.mockResolvedValue({ user, isSignedIn: true, hasAccount: true });
  await renderTab();
  await page.getByRole('button', { name: 'Sign Out' }).click();
  await expect.poll(() => mocks.signOut.mock.calls.length).toBe(1);
  // The session is read again once signing out has finished.
  await expect.poll(() => mocks.getSession.mock.calls.length).toBe(2);
}

it('shows an error when sign-out fails', async () => {
  mocks.signOut.mockResolvedValue({ success: false, error: 'keychain is locked' });
  await signOut();
  await expect
    .poll(() => toastError.mock.calls)
    .toEqual([['Sign out failed', { description: 'keychain is locked' }]]);
});

it('shows no error when sign-out succeeds', async () => {
  mocks.signOut.mockResolvedValue({ success: true });
  await signOut();
  expect(toastError).not.toHaveBeenCalled();
});

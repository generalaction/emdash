import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { SignInStep } from './sign-in-step';

const mocks = vi.hoisted(() => ({
  session: { user: null as object | null, isSignedIn: false, hasAccount: false },
  signIn: vi.fn(),
}));

vi.mock('@core/features/account/api/browser/useAccount', () => ({
  useAccountSession: () => ({ data: mocks.session, isLoading: false }),
  useAccountSignIn: () => ({ mutateAsync: mocks.signIn, isPending: false }),
}));

afterEach(async () => {
  await cleanup();
});

it('says that GitHub was not connected before onboarding continues', async () => {
  const user = { userId: 'u1', username: 'ada', avatarUrl: '', email: '' };
  mocks.signIn.mockImplementation(async () => {
    mocks.session = { user, isSignedIn: true, hasAccount: true };
    return { success: true, user, providerTokenWarning: 'secure storage failed' };
  });
  const onComplete = vi.fn();
  await render(<SignInStep onComplete={onComplete} />);

  await page.getByRole('button', { name: 'Sign in with GitHub' }).click();

  await expect
    .element(page.getByText('GitHub was not connected: secure storage failed'))
    .toBeVisible();
  await expect.element(page.getByText('Connected as @ada')).toBeVisible();
  expect(onComplete).not.toHaveBeenCalled();

  await page.getByRole('button', { name: 'Continue' }).click();
  expect(onComplete).toHaveBeenCalledTimes(1);
});

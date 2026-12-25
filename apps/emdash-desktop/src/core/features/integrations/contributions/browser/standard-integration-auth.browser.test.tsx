import '@emdash/ui/style.css';
import { Dialog } from '@emdash/ui/react/primitives';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import type { IntegrationProviderDescriptor } from '@core/features/integrations/api/contract';
import { StandardIntegrationAuth } from './standard-integration-auth';

const mocks = vi.hoisted(() => ({ signIn: vi.fn(), linkProvider: vi.fn() }));

vi.mock('@core/features/account/api/browser/useAccount', () => ({
  useAccountSession: () => ({ data: { isSignedIn: false, hasAccount: false } }),
  useAccountSignIn: () => ({ mutateAsync: mocks.signIn }),
  useAccountLinkProvider: () => ({ mutateAsync: mocks.linkProvider }),
}));
vi.mock('@core/features/integrations/browser/device-sign-in', () => ({
  DeviceSignIn: () => null,
}));
vi.mock('@core/features/integrations/browser/integration-setup-modal', () => ({
  IntegrationSetupForm: () => null,
}));

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  await cleanup();
});

async function renderAuth(providerId = 'github') {
  const onSuccess = vi.fn();
  const metadata = {
    id: providerId,
    name: providerId,
    auth: { methods: [{ kind: 'oauth', providerId }] },
  } as unknown as IntegrationProviderDescriptor;
  await render(
    <Dialog.Root open>
      <Dialog.Content>
        <StandardIntegrationAuth metadata={metadata} onSuccess={onSuccess} onClose={vi.fn()} />
      </Dialog.Content>
    </Dialog.Root>
  );
  return { onSuccess };
}

describe('StandardIntegrationAuth', () => {
  it('shows an error when sign-in rejects', async () => {
    mocks.signIn.mockRejectedValue(new Error('connection closed'));
    const { onSuccess } = await renderAuth();

    await page.getByRole('button', { name: 'Continue' }).click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('connection closed');
    await expect.element(page.getByRole('button', { name: 'Continue' })).toBeEnabled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('stays open with the reason when only the Emdash sign-in succeeded', async () => {
    mocks.signIn.mockResolvedValue({
      success: true,
      providerTokenWarning: 'The GitHub token belongs to a different account.',
    });
    const { onSuccess } = await renderAuth();

    await page.getByRole('button', { name: 'Continue' }).click();

    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('The GitHub token belongs to a different account.');
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('links another provider although the GitHub token from sign-in was not saved', async () => {
    mocks.signIn.mockResolvedValue({ success: true, providerTokenWarning: 'storage failed' });
    mocks.linkProvider.mockResolvedValue({ success: true });
    const { onSuccess } = await renderAuth('gitlab');

    await page.getByRole('button', { name: 'Continue' }).click();

    await expect.poll(() => onSuccess.mock.calls.length).toBe(1);
    expect(mocks.linkProvider).toHaveBeenCalledWith({ provider: 'gitlab' });
  });
});

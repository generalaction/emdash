import { Dialog } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page, userEvent } from 'vitest/browser';
import { DeviceSignIn } from './device-sign-in';

const mocks = vi.hoisted(() => ({ openExternal: vi.fn(async () => undefined) }));

vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  openExternal: mocks.openExternal,
}));
vi.mock('@core/features/integrations/api/browser/client', () => ({
  getIntegrationsClient: async () => ({
    startDeviceFlow: async () => ({
      success: true,
      flowId: 'flow-1',
      userCode: 'WDJB-MJHT',
      verificationUri: 'https://example.invalid/device',
      verificationUriComplete: 'https://example.invalid/device?code=WDJB-MJHT',
      expiresIn: 900,
    }),
    completeDeviceFlow: () => new Promise(() => {}),
    cancelDeviceFlow: async () => undefined,
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  await cleanup();
});

async function renderSignIn() {
  const onBack = vi.fn();
  await render(
    <QueryClientProvider client={new QueryClient()}>
      <Dialog.Root open>
        <Dialog.Content>
          <DeviceSignIn
            integrationId="github"
            providerName="GitHub"
            onSuccess={vi.fn()}
            onBack={onBack}
          />
        </Dialog.Content>
      </Dialog.Root>
    </QueryClientProvider>
  );
  await expect.element(page.getByText('WDJB-MJHT')).toBeVisible();
  return { onBack };
}

describe('DeviceSignIn', () => {
  it('Enter on a focused button runs that button', async () => {
    const { onBack } = await renderSignIn();
    (page.getByRole('button', { name: 'Back' }).element() as HTMLElement).focus();

    await userEvent.keyboard('{Enter}');

    expect(onBack).toHaveBeenCalledTimes(1);
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('Enter opens the provider when no control has focus', async () => {
    const { onBack } = await renderSignIn();
    (document.activeElement as HTMLElement | null)?.blur();

    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    );

    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(
      'https://example.invalid/device?code=WDJB-MJHT'
    );
    expect(onBack).not.toHaveBeenCalled();
  });
});

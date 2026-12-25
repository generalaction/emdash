import { afterEach, describe, expect, it, vi } from 'vitest';
import { initNotificationDeliveryListener } from './delivery-listener';

const mocks = vi.hoisted(() => ({
  getNotificationsClient: vi.fn(),
  subscribe: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('../api/client', () => ({
  getNotificationsClient: mocks.getNotificationsClient,
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { error: mocks.logError },
}));
vi.mock('@core/primitives/notifications/browser/open-handlers', () => ({
  runNotificationOpenHandler: vi.fn(),
}));

describe('notification delivery listener', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('logs a failed delivery subscription', async () => {
    mocks.subscribe.mockResolvedValue(() => {});
    mocks.getNotificationsClient.mockResolvedValue({
      delivery: { subscribe: mocks.subscribe },
    });

    const cleanup = initNotificationDeliveryListener(vi.fn());
    await vi.waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());

    const [, options] = mocks.subscribe.mock.calls[0]!;
    const error = new Error('delivery failed');
    options.onError(error, { retrying: false });

    expect(mocks.logError).toHaveBeenCalledWith(
      'Notification delivery subscription failed',
      { error }
    );
    cleanup();
  });
});

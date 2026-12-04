// Guards e83c0de9f0 (#558): in development the updater is neither configured nor started,
// even with the former EMDASH_DEV_UPDATES=true opt-in.
import { afterEach, expect, it, vi } from 'vitest';
import { UpdateService } from './update-service';

const mocks = vi.hoisted(() => ({ getUpdater: vi.fn(() => ({ on: vi.fn() })) }));
vi.mock('electron-updater', () => ({
  default: {
    get autoUpdater() {
      return mocks.getUpdater();
    },
  },
}));
vi.mock('@main/core/app/utils', () => ({ resolveAppVersion: async () => '1.2.5' }));
vi.mock('@main/lib/logger', () => ({
  log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([undefined, 'true'])(
  'does not set up electron-updater in development (EMDASH_DEV_UPDATES=%s)',
  async (devUpdates) => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('EMDASH_DEV_UPDATES', devUpdates);
    const service = new UpdateService();
    await service.initialize();
    expect(mocks.getUpdater).not.toHaveBeenCalled();
    expect(service.isActive).toBe(false);
    service.dispose();
  }
);

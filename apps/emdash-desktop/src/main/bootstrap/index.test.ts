import { TimeoutError } from '@emdash/shared/scheduling';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  config: { isDev: false },
  appExit: vi.fn(),
  appRelaunch: vi.fn(),
  appScopeDispose: vi.fn(async () => {}),
  bootWindow: vi.fn(),
  finishBoot: vi.fn<() => Promise<void>>(),
  ipcHandlers: new Map<string, (event: unknown, action: unknown) => unknown>(),
  observePreviousBoot: vi.fn(() => ({ booting: false, failures: 0 })),
  recordBootFailure: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { exit: mocks.appExit, relaunch: mocks.appRelaunch },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, action: unknown) => unknown) =>
      mocks.ipcHandlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock('@main/lib/logger', async () => ({
  log: (await import('@emdash/shared/logger')).noopLogger,
}));
vi.mock('@main/host/window', () => ({ getMainWindow: () => undefined }));
vi.mock('./core/config', () => ({
  loadAppConfig: () => mocks.config,
  setAppConfig: vi.fn(),
}));
vi.mock('./core/app-scope', () => ({ appScope: { dispose: mocks.appScopeDispose } }));
vi.mock('./core/boot-guard', () => ({
  describeCrashLoop: vi.fn(() => 'crash loop'),
  markBootSuccessful: vi.fn(),
  observePreviousBoot: mocks.observePreviousBoot,
  recordBootFailure: mocks.recordBootFailure,
  writeBootingMarker: vi.fn(),
}));
vi.mock('./boot/preflight', () => ({ runBootPreflight: vi.fn(async () => {}) }));
vi.mock('./boot/phases/window', () => ({ bootWindow: mocks.bootWindow }));
vi.mock('./boot', () => ({ finishBoot: mocks.finishBoot }));

// Electron-only; the boot timeline reads it.
Object.assign(process, { getCreationTime: () => null });

import { main } from './index';

describe('bootstrap main', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ipcHandlers.clear();
  });

  it('records a worker timeout and hands the same error to the recovery path', async () => {
    const timeout = new TimeoutError(30_000);
    mocks.finishBoot.mockRejectedValue(timeout);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    // entry/main.ts passes this rejection to enterSafeMode, which opens Recovery.
    await expect(main()).rejects.toBe(timeout);

    expect(mocks.recordBootFailure).toHaveBeenCalledWith(mocks.config, timeout);
    expect(mocks.appScopeDispose).toHaveBeenCalledWith(timeout);
    expect(exit).not.toHaveBeenCalled();
    exit.mockRestore();
  });
});

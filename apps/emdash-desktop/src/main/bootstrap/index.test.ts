import { TimeoutError } from '@emdash/shared/scheduling';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  config: { isDev: false },
  appExit: vi.fn(),
  appRelaunch: vi.fn(),
  appScopeDispose: vi.fn(async () => {}),
  bootWindow: vi.fn(),
  clearBootMarkerIfStillBooting: vi.fn(),
  enterSafeMode: vi.fn(async () => {}),
  finishBoot: vi.fn<() => Promise<void>>(),
  ipcHandlers: new Map<string, (event: unknown, action: unknown) => unknown>(),
  observePreviousBoot: vi.fn<
    () => { booting: boolean; failures: number; lastFailureTimedOut?: boolean }
  >(() => ({ booting: false, failures: 0 })),
  recordBootFailure: vi.fn(),
  takeNormalStartRequest: vi.fn(() => false),
  mainWindow: {
    isDestroyed: vi.fn(() => false),
    destroy: vi.fn(),
    webContents: { isDestroyed: vi.fn(() => true) },
  },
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
vi.mock('@main/host/window', () => ({ getMainWindow: () => mocks.mainWindow }));
vi.mock('./core/config', () => ({
  getAppConfig: () => mocks.config,
  loadAppConfig: () => mocks.config,
  setAppConfig: vi.fn(),
}));
vi.mock('./core/app-scope', () => ({ appScope: { dispose: mocks.appScopeDispose } }));
vi.mock('./core/recovery', () => ({ enterSafeMode: mocks.enterSafeMode }));
vi.mock('./core/boot-guard', () => ({
  clearBootMarkerIfStillBooting: mocks.clearBootMarkerIfStillBooting,
  describeCrashLoop: vi.fn(() => 'crash loop'),
  markBootSuccessful: vi.fn(),
  observePreviousBoot: mocks.observePreviousBoot,
  recordBootFailure: mocks.recordBootFailure,
  takeNormalStartRequest: mocks.takeNormalStartRequest,
  writeBootingMarker: vi.fn(),
}));
vi.mock('@main/lib/telemetry', () => ({ telemetryService: { capture: vi.fn() } }));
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
    mocks.observePreviousBoot.mockReturnValue({ booting: false, failures: 0 });
    mocks.finishBoot.mockResolvedValue(undefined);
    mocks.mainWindow.isDestroyed.mockReturnValue(false);
    mocks.mainWindow.destroy.mockReset();
  });

  it('records a worker timeout and hands the same error to the recovery path', async () => {
    const timeout = new TimeoutError(30_000);
    mocks.finishBoot.mockRejectedValue(timeout);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    // entry/main.ts passes this rejection to enterSafeMode, which opens Recovery.
    await expect(main()).rejects.toBe(timeout);

    expect(mocks.recordBootFailure).toHaveBeenCalledWith(mocks.config, timeout);
    expect(mocks.appScopeDispose).toHaveBeenCalledWith(timeout);
    expect(mocks.mainWindow.destroy).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  it('clears the ready signal after a failed start before opening recovery', async () => {
    let bootSignals: { windowPhaseReady: boolean } | undefined;
    mocks.bootWindow.mockImplementation(async (signals: { windowPhaseReady: boolean }) => {
      bootSignals = signals;
      signals.windowPhaseReady = true;
    });
    const bootError = new Error('backend failed to start');
    mocks.finishBoot.mockRejectedValue(bootError);

    await expect(main()).rejects.toBe(bootError);

    expect(bootSignals?.windowPhaseReady).toBe(false);
    expect(mocks.mainWindow.destroy).toHaveBeenCalledOnce();
  });

  it('opens crash-loop Recovery and tells it the last failure was a timeout', async () => {
    mocks.observePreviousBoot.mockReturnValue({
      booting: false,
      failures: 2,
      lastFailureTimedOut: true,
    });

    await main();

    expect(mocks.enterSafeMode).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'TimeoutError', message: 'crash loop' })
    );
    expect(mocks.finishBoot).not.toHaveBeenCalled();
  });

  it('starts normally when Recovery asked to try again, despite the failure count', async () => {
    mocks.observePreviousBoot.mockReturnValue({ booting: false, failures: 2 });
    mocks.takeNormalStartRequest.mockReturnValue(true);

    await main();

    expect(mocks.enterSafeMode).not.toHaveBeenCalled();
    expect(mocks.finishBoot).toHaveBeenCalledOnce();
  });

  it('counts a start that hangs as a failed start-up timeout when the watchdog trips', async () => {
    vi.useFakeTimers();
    try {
      mocks.finishBoot.mockReturnValue(new Promise(() => {}));
      void main();

      await vi.advanceTimersByTimeAsync(59_999);
      expect(mocks.recordBootFailure).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(mocks.recordBootFailure).toHaveBeenCalledWith(
        mocks.config,
        expect.objectContaining({
          name: 'TimeoutError',
          message: expect.stringContaining('Emdash did not finish starting'),
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count a restart from the splash escape hatch as a failed launch', async () => {
    await main();
    const order: string[] = [];
    mocks.clearBootMarkerIfStillBooting.mockImplementation(() => void order.push('clear'));
    mocks.appRelaunch.mockImplementation(() => void order.push('relaunch'));

    await mocks.ipcHandlers.get('emdash:boot-escape')?.({}, 'restart');

    expect(order).toEqual(['clear', 'relaunch']);
    expect(mocks.appExit).toHaveBeenCalledWith(0);
  });

  it('clears the ready signal and destroys the main window before opening recovery', async () => {
    let bootSignals: { windowPhaseReady: boolean } | undefined;
    mocks.bootWindow.mockImplementation(async (signals: { windowPhaseReady: boolean }) => {
      bootSignals = signals;
      signals.windowPhaseReady = true;
    });
    let resolveFinish!: () => void;
    mocks.finishBoot.mockReturnValue(new Promise<void>((resolve) => (resolveFinish = resolve)));

    const pendingMain = main();
    await vi.waitFor(() => expect(mocks.ipcHandlers.has('emdash:boot-escape')).toBe(true));
    await mocks.ipcHandlers.get('emdash:boot-escape')?.({}, 'open-recovery');

    expect(bootSignals?.windowPhaseReady).toBe(false);
    expect(mocks.mainWindow.destroy).toHaveBeenCalledOnce();
    expect(mocks.enterSafeMode).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Recovery was requested from the boot escape hatch' })
    );

    resolveFinish();
    await pendingMain;
  });
});

import type { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../core/config';
import { BootAborted } from '../types';
import { prepareElectron } from './prepare-electron';

const mocks = vi.hoisted(() => ({
  app: null as unknown as EventEmitter & {
    requestSingleInstanceLock: ReturnType<typeof vi.fn>;
    quit: ReturnType<typeof vi.fn>;
    whenReady: ReturnType<typeof vi.fn>;
  },
  showMainWindow: vi.fn(),
  focusRecoveryWindow: vi.fn(),
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  mocks.app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: vi.fn(() => true),
    quit: vi.fn(),
    whenReady: vi.fn(async () => {}),
  });
  return { app: mocks.app };
});
vi.mock('@/assets/images/emdash/emdash-dev.png?asset', () => ({ default: '/dev-icon.png' }));
vi.mock('@main/host/file-logger', () => ({
  initializeFileLogger: vi.fn(),
  registerProcessErrorLogging: vi.fn(),
}));
vi.mock('@main/host/protocol', () => ({ registerAppScheme: vi.fn() }));
vi.mock('@main/lib/logger', () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock('@main/host/window', () => ({ showMainWindow: mocks.showMainWindow }));
vi.mock('@main/host/recovery/recovery-window', () => ({
  focusRecoveryWindow: mocks.focusRecoveryWindow,
}));

const packaged = { isDev: false } as AppConfig;

beforeEach(() => {
  mocks.app.removeAllListeners();
  mocks.app.requestSingleInstanceLock.mockReset().mockReturnValue(true);
  mocks.app.quit.mockReset();
  mocks.showMainWindow.mockReset();
  mocks.focusRecoveryWindow.mockReset();
});

// c6aaf473cb: launching the app while the auto-updater restarted it started a
// second instance; the duplicate must quit and the running one must come forward.
describe('prepareElectron single-instance lock', () => {
  it('quits a duplicate instance before the app becomes ready', async () => {
    mocks.app.requestSingleInstanceLock.mockReturnValue(false);

    await expect(prepareElectron(packaged, { windowPhaseReady: false })).rejects.toBeInstanceOf(
      BootAborted
    );
    expect(mocks.app.quit).toHaveBeenCalledOnce();
    expect(mocks.app.whenReady).not.toHaveBeenCalled();
  });

  it('focuses the recovery window instead of opening the main window before boot is ready', async () => {
    await prepareElectron(packaged, { windowPhaseReady: false });
    mocks.app.emit('activate');
    await vi.waitFor(() => expect(mocks.focusRecoveryWindow).toHaveBeenCalledOnce());
    expect(mocks.showMainWindow).not.toHaveBeenCalled();
  });

  it('focuses the existing window when a second instance launches', async () => {
    const signals = { windowPhaseReady: false };
    await prepareElectron(packaged, signals);
    expect(mocks.app.requestSingleInstanceLock).toHaveBeenCalledOnce();

    signals.windowPhaseReady = true;
    mocks.app.emit('second-instance');
    await vi.waitFor(() => expect(mocks.showMainWindow).toHaveBeenCalledOnce());
  });

  it('focuses recovery when a second instance launches before boot is ready', async () => {
    await prepareElectron(packaged, { windowPhaseReady: false });
    mocks.app.emit('second-instance');
    await vi.waitFor(() => expect(mocks.focusRecoveryWindow).toHaveBeenCalledOnce());
    expect(mocks.showMainWindow).not.toHaveBeenCalled();
  });
});

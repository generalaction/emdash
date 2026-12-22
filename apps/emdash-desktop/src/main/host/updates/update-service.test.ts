import { EventEmitter } from 'node:events';
import { deferred } from '@emdash/shared/testing';
import { createInProcessWire } from '@emdash/wire/rpc';
import type { UpdateInfo } from 'electron-updater';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updatesContract } from '@core/features/updates/api/contract';
import { createUpdatesWireController } from '@core/features/updates/node/wire-controller';
import { log } from '@main/lib/logger';
import { UpdateService } from './update-service';
import { formatUpdaterError } from './utils';

const mocks = vi.hoisted(() => ({ getUpdater: vi.fn(), canInstallSilently: vi.fn() }));
vi.mock('./silent-install', () => ({ canInstallSilently: mocks.canInstallSilently }));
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

const info: UpdateInfo = { version: '1.2.6', files: [], path: '', sha512: '', releaseDate: '' };
const updater = Object.assign(new EventEmitter(), {
  checkForUpdatesAndNotify: vi.fn(async () => {
    updater.emit('checking-for-update');
    updater.emit('update-available', info);
    return { updateInfo: info };
  }),
  downloadUpdate: vi.fn<() => Promise<string[]>>(),
  quitAndInstall: vi.fn(),
  autoInstallOnAppQuit: true,
});
const { platform } = process;
let service: UpdateService;
let transfer: ReturnType<typeof deferred<string[]>>;

async function start(os: NodeJS.Platform = platform) {
  service?.dispose();
  Object.defineProperty(process, 'platform', { value: os });
  updater.removeAllListeners();
  updater.autoInstallOnAppQuit = true;
  service = new UpdateService();
  await service.initialize();
  await service.checkForUpdates();
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubEnv('DEV', false);
  vi.clearAllMocks();
  mocks.getUpdater.mockReturnValue(updater);
  mocks.canInstallSilently.mockResolvedValue(true);
  transfer = deferred<string[]>();
  updater.downloadUpdate.mockImplementation(() => transfer.promise);
  await start();
});
afterEach(() => {
  service.dispose();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  Object.defineProperty(process, 'platform', { value: platform });
});

describe('desktop update lifecycle', () => {
  // 7bcc0d4fc9: electron-updater's own log lines dumped raw HTTP error bodies
  // (whole HTML pages) and unredacted details to the terminal.
  it('sanitizes what electron-updater logs', () => {
    const logger = (updater as { logger?: { error(...args: unknown[]): void } }).logger;
    const error = Object.assign(
      new Error('HttpError: 404 \n<!DOCTYPE html><html><body>Not Found</body></html>'),
      { statusCode: 404 }
    );
    logger?.error(error, 'Data: <html>secret page</html>');

    expect(log.error).toHaveBeenCalledOnce();
    const args = vi.mocked(log.error).mock.calls[0]!;
    expect(args[0]).toBe('[autoUpdater]');
    expect(args.slice(1).every((arg) => typeof arg === 'string')).toBe(true);
    const logged = JSON.stringify(args).toLowerCase();
    for (const fragment of ['<html', '<!doctype', 'secret page']) {
      expect(logged).not.toContain(fragment);
    }
  });

  // 7bcc0d4fc9: the error shown to the user was the raw updater message, HTML body included.
  it('shows the user a concise updater error without the HTML body', () => {
    const error = Object.assign(
      new Error('HttpError: 502 \n<!DOCTYPE html><html><body>Bad Gateway</body></html>'),
      { statusCode: 502 }
    );
    updater.emit('error', error);
    const shown = service.getState().error ?? '';
    expect(shown).toContain('502');
    for (const fragment of ['<html', '<!doctype', 'bad gateway']) {
      expect(shown.toLowerCase()).not.toContain(fragment);
    }
  });

  // 84170f207b: update checks could be answered from an HTTP cache and miss the latest release.
  it('asks the update feed to bypass caches', () => {
    expect((updater as { requestHeaders?: Record<string, string> }).requestHeaders).toEqual(
      expect.objectContaining({ 'Cache-Control': 'no-cache' })
    );
  });

  it('acknowledges a download over Wire without waiting for the transfer or its deadline', async () => {
    const wire = createInProcessWire(
      updatesContract,
      createUpdatesWireController({
        checkForUpdates: () => service.checkForUpdates(),
        downloadUpdate: () => service.downloadUpdate(),
        quitAndInstall: () => service.quitAndInstall(),
        openLatestRelease: async () => {},
        getState: () => service.getState(),
        fetchReleaseNotes: async () => null,
        formatError: formatUpdaterError,
      })
    );
    try {
      const result = wire.client.download(undefined);
      const received = vi.fn();
      void result.then(received, received);
      await vi.advanceTimersByTimeAsync(1);
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.getState().status).toBe('downloading');
      updater.emit('update-downloaded', info);
      transfer.resolve([]);
      expect(service.getState().status).toBe('downloaded');
    } finally {
      await wire.dispose();
    }
  });

  it('accepts repeated start requests without a second transfer', async () => {
    service.downloadUpdate();
    expect(() => service.downloadUpdate()).not.toThrow();
    await vi.advanceTimersByTimeAsync(1);
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1);
    updater.emit('update-downloaded', info);
    transfer.resolve([]);
    expect(() => service.downloadUpdate()).not.toThrow();
    service.quitAndInstall();
    expect(() => service.downloadUpdate()).not.toThrow();
  });

  // #3583: on Windows, Restart opened the setup wizard and waited for Next instead of installing.
  it('installs a downloaded update silently and relaunches the app', async () => {
    service.downloadUpdate();
    await vi.advanceTimersByTimeAsync(1);
    updater.emit('update-downloaded', info);
    transfer.resolve([]);
    service.quitAndInstall();
    await vi.advanceTimersByTimeAsync(250);
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true);
  });

  it.each([
    ['says no', async () => false],
    ['rejects', () => Promise.reject(new Error('lookup failed'))],
    ['never settles', () => new Promise<boolean>(() => {})],
  ])('installs once with the wizard when the silent check %s', async (_name, check) => {
    mocks.canInstallSilently.mockImplementation(check);
    service.downloadUpdate();
    await vi.advanceTimersByTimeAsync(1);
    updater.emit('update-downloaded', info);
    transfer.resolve([]);
    service.quitAndInstall();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updater.quitAndInstall.mock.calls).toEqual([[false, true]]);
    expect(service.getState().status).toBe('installing');
  });

  // #3698: quitting after a download installs silently, so it needs the same check as Restart.
  it.each([
    ['allows it', async () => true, true],
    ['says no', async () => false, false],
    ['rejects', () => Promise.reject(new Error('lookup failed')), false],
    ['allows it too late', () => new Promise<boolean>((r) => setTimeout(r, 6_000, true)), false],
  ])('on Windows, sets install on quit when the check %s', async (_name, check, expected) => {
    await start('win32');
    mocks.canInstallSilently.mockImplementation(check);
    service.downloadUpdate();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updater.autoInstallOnAppQuit).toBe(expected);
  });

  it('on Windows, starts the download without waiting and keeps install on quit off until the check ends', async () => {
    await start('win32');
    const check = deferred<boolean>();
    mocks.canInstallSilently.mockReturnValue(check.promise);
    service.downloadUpdate();
    await vi.advanceTimersByTimeAsync(1);
    expect(updater.downloadUpdate).toHaveBeenCalledOnce();
    expect(updater.autoInstallOnAppQuit).toBe(false);
    check.resolve(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(updater.autoInstallOnAppQuit).toBe(true);
  });

  it('on Windows, ignores an older check after a retried download', async () => {
    await start('win32');
    const older = deferred<boolean>();
    mocks.canInstallSilently.mockReturnValueOnce(older.promise).mockResolvedValueOnce(false);
    service.downloadUpdate();
    transfer.reject(new Error('Connection interrupted'));
    await vi.advanceTimersByTimeAsync(1);
    transfer = deferred<string[]>();
    service.downloadUpdate();
    await vi.advanceTimersByTimeAsync(1);
    older.resolve(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.canInstallSilently).toHaveBeenCalledTimes(2);
    expect(updater.autoInstallOnAppQuit).toBe(false);
  });

  it('on Windows, checks again on Restart', async () => {
    await start('win32');
    service.downloadUpdate();
    await vi.advanceTimersByTimeAsync(1);
    updater.emit('update-downloaded', info);
    transfer.resolve([]);
    mocks.canInstallSilently.mockResolvedValue(false);
    service.quitAndInstall();
    await vi.advanceTimersByTimeAsync(250);
    expect(updater.quitAndInstall.mock.calls).toEqual([[false, true]]);
  });

  it('on Windows, starts with install on quit off', async () => {
    await start('win32');
    expect(updater.autoInstallOnAppQuit).toBe(false);
  });

  it('on Windows, turns install on quit off while Restart decides', async () => {
    await start('win32');
    service.downloadUpdate();
    await vi.advanceTimersByTimeAsync(1);
    updater.emit('update-downloaded', info);
    transfer.resolve([]);
    expect(updater.autoInstallOnAppQuit).toBe(true);
    mocks.canInstallSilently.mockReturnValue(new Promise<boolean>(() => {}));
    service.quitAndInstall();
    expect(updater.autoInstallOnAppQuit).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('on Windows, ignores the check of the download once Restart is clicked', async () => {
    await start('win32');
    const check = deferred<boolean>();
    mocks.canInstallSilently.mockReturnValueOnce(check.promise);
    service.downloadUpdate();
    await vi.advanceTimersByTimeAsync(1);
    updater.emit('update-downloaded', info);
    transfer.resolve([]);
    service.quitAndInstall();
    check.resolve(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(updater.autoInstallOnAppQuit).toBe(false);
  });

  it.each(['darwin', 'linux'] as const)('leaves install on quit on for %s', async (os) => {
    await start(os);
    service.downloadUpdate();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updater.downloadUpdate).toHaveBeenCalledOnce();
    expect(mocks.canInstallSilently).not.toHaveBeenCalled();
    updater.emit('update-downloaded', info);
    transfer.resolve([]);
    service.quitAndInstall();
    await vi.advanceTimersByTimeAsync(250);
    expect(updater.quitAndInstall).toHaveBeenCalledOnce();
    expect(updater.autoInstallOnAppQuit).toBe(true);
  });

  it('offers the update again when the installer call fails', async () => {
    updater.quitAndInstall.mockImplementationOnce(() => {
      throw new Error('spawn failed');
    });
    service.downloadUpdate();
    await vi.advanceTimersByTimeAsync(1);
    updater.emit('update-downloaded', info);
    transfer.resolve([]);
    service.quitAndInstall();
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getState().status).toBe('downloaded');
  });

  it('preserves active and ready updates when checks or late check events arrive', async () => {
    service.downloadUpdate();
    await service.checkForUpdates();
    expect(updater.checkForUpdatesAndNotify).toHaveBeenCalledTimes(1);
    updater.emit('checking-for-update');
    updater.emit('update-available', { ...info, version: '1.2.7' });
    updater.emit('update-not-available');
    expect(service.getState()).toMatchObject({ status: 'downloading', availableVersion: '1.2.6' });
    updater.emit('update-downloaded', info);
    transfer.resolve([]);
    await service.checkForUpdates();
    expect(service.getState().status).toBe('downloaded');
    expect(updater.checkForUpdatesAndNotify).toHaveBeenCalledTimes(1);
  });

  it('publishes a real transfer failure once and clears it on retry', async () => {
    const publisher = { available: vi.fn(), downloaded: vi.fn(), error: vi.fn() };
    service.setNotificationPublisher(publisher);
    service.downloadUpdate();
    const error = new Error('Connection interrupted');
    updater.emit('error', error);
    transfer.reject(error);
    await vi.advanceTimersByTimeAsync(1);
    expect(service.getState()).toMatchObject({ status: 'error', error: 'Connection interrupted' });
    expect(publisher.error).toHaveBeenCalledTimes(1);
    transfer = deferred<string[]>();
    service.downloadUpdate();
    expect(service.getState()).toMatchObject({
      status: 'downloading',
      error: undefined,
      downloadProgress: undefined,
    });
    updater.emit('update-downloaded', info);
    transfer.resolve([]);
    expect(service.getState().error).toBeUndefined();
  });
});

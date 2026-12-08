import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { UpdateInfo } from 'electron-updater';
import type { AppAdapter } from 'electron-updater/out/AppAdapter';
import { NsisUpdater } from 'electron-updater/out/NsisUpdater';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateService } from './update-service';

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

const INSTALLER = 'installer';
const sha512 = createHash('sha512').update(INSTALLER).digest('base64');
const info: UpdateInfo = {
  version: '1.2.6',
  files: [{ url: 'emdash-x64.exe', sha512 }],
  path: 'emdash-x64.exe',
  sha512,
  releaseDate: '2026-12-08T00:00:00.000Z',
};
const { platform } = process;
const transfer = vi.fn(async (_url: URL, destination: string) => {
  await writeFile(destination, INSTALLER);
});
let dir: string;
const services: UpdateService[] = [];

/** Starts the app with electron-updater's real Windows updater. Only network and spawn are faked. */
async function launch() {
  const quitHandlers: ((exitCode: number) => void)[] = [];
  const app: AppAdapter = {
    version: '1.2.5',
    name: 'emdash',
    isPackaged: true,
    appUpdateConfigPath: join(dir, 'app-update.yml'),
    userDataPath: dir,
    baseCachePath: dir,
    whenReady: async () => {},
    relaunch: () => {},
    quit: () => {},
    onQuit: (handler) => quitHandlers.push(handler),
  };
  const updater = new NsisUpdater(null, app);
  const spawn = vi.fn(async () => true);
  Object.assign(updater, {
    httpExecutor: { download: transfer },
    spawnLog: spawn,
    disableDifferentialDownload: true,
  });
  updater.setFeedURL({
    provider: 'custom',
    updateProvider: class {
      fileExtraDownloadHeaders = null;
      setRequestHeaders = () => {};
      getLatestVersion = async () => info;
      resolveFiles = () => [
        { url: new URL('https://example.com/emdash-x64.exe'), info: info.files[0] },
      ];
    } as never,
  });
  mocks.getUpdater.mockReturnValue(updater);
  // The service module keeps the updater, so a new start needs a new module.
  vi.resetModules();
  const { UpdateService } = await import('./update-service');
  const service = new UpdateService();
  services.push(service);
  await service.initialize();
  await service.checkForUpdates();
  return {
    service,
    updater,
    spawn,
    download: async () => {
      service.downloadUpdate();
      await vi.waitFor(() => expect(service.getState().status).toBe('downloaded'), 5_000);
    },
    quit: () => quitHandlers.forEach((handler) => handler(0)),
  };
}

// The first import is slow on a cold cache and should not count against a test's time limit.
beforeAll(async () => {
  await import('./update-service');
}, 60_000);
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv('DEV', false);
  Object.defineProperty(process, 'platform', { value: 'win32' });
  dir = await mkdtemp(join(tmpdir(), 'emdash-install-on-quit-'));
  await writeFile(join(dir, 'app-update.yml'), 'updaterCacheDirName: updater\n');
});
afterEach(async () => {
  for (const service of services.splice(0)) service.dispose();
  Object.defineProperty(process, 'platform', { value: platform });
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

// #3698: quitting after a download removed the running copy when a second one was installed.
describe('quitting after a download on Windows', () => {
  it('installs silently when the check allows it', async () => {
    mocks.canInstallSilently.mockResolvedValue(true);
    const app = await launch();
    await app.download();
    app.quit();
    expect(app.spawn.mock.calls).toEqual([
      [join(dir, 'updater', 'pending', 'emdash-x64.exe'), ['--updated', '/S']],
    ]);
  });

  it.each([
    ['says no', async () => false],
    ['rejects', () => Promise.reject(new Error('lookup failed'))],
    ['has not settled', () => new Promise<boolean>(() => {})],
  ])('installs nothing when the check %s, and reuses the download next time', async (_, check) => {
    mocks.canInstallSilently.mockImplementation(check);
    const app = await launch();
    await app.download();
    app.quit();
    expect(app.spawn).not.toHaveBeenCalled();

    const next = await launch();
    expect(next.service.getState()).toMatchObject({
      status: 'available',
      availableVersion: '1.2.6',
    });
    await next.download();
    expect(transfer).toHaveBeenCalledOnce();
  });

  it('installs after a retry whose check ends last, if the failed attempt added the quit handler', async () => {
    let allow = (_: boolean) => {};
    mocks.canInstallSilently
      .mockResolvedValueOnce(true)
      .mockReturnValueOnce(new Promise<boolean>((resolve) => (allow = resolve)));
    // electron-updater adds the handler, then fails to copy the blockmap because it is a folder.
    const blockmap = join(dir, 'updater', 'pending', 'current.blockmap');
    transfer.mockImplementationOnce(async (_url, destination) => {
      await writeFile(destination, INSTALLER);
      await mkdir(join(dirname(destination), 'current.blockmap'));
    });
    const app = await launch();
    app.service.downloadUpdate();
    await vi.waitFor(() => expect(app.service.getState().status).toBe('error'), 5_000);
    await rm(blockmap, { recursive: true });

    await app.download();
    expect(app.updater.autoInstallOnAppQuit).toBe(false);
    allow(true);
    await new Promise((resolve) => setImmediate(resolve));
    app.quit();
    expect(app.spawn).toHaveBeenCalledOnce();
  });
});

import { expect, it, vi } from 'vitest';

type NavigationListener = (event: { preventDefault(): void }, url: string) => void | Promise<void>;

const mocks = vi.hoisted(() => ({
  checkForUpdates: vi.fn(async () => null),
  clearBootFailureMarker: vi.fn(),
  requestNormalStart: vi.fn(),
  downloadUpdate: vi.fn(() => {}),
  executeJavaScript: vi.fn(async () => undefined),
  exit: vi.fn(),
  initialize: vi.fn(async () => {}),
  loadURL: vi.fn(async () => {}),
  navigationListener: undefined as NavigationListener | undefined,
  openPath: vi.fn(async () => ''),
  quit: vi.fn(),
  quitAndInstall: vi.fn(),
  relaunch: vi.fn(),
  setWindowOpenHandler: vi.fn(),
  show: vi.fn(),
  focus: vi.fn(),
  showItemInFolder: vi.fn(),
  subscribe: vi.fn(() => vi.fn()),
}));

vi.mock('electron', () => {
  class BrowserWindow {
    readonly webContents = {
      executeJavaScript: mocks.executeJavaScript,
      on: (event: string, listener: NavigationListener) => {
        if (event === 'will-navigate') mocks.navigationListener = listener;
      },
      setWindowOpenHandler: mocks.setWindowOpenHandler,
    };

    isDestroyed(): boolean {
      return false;
    }

    show(): void {
      mocks.show();
    }

    focus(): void {
      mocks.focus();
    }

    on(): void {}

    once(): void {}

    loadURL = mocks.loadURL;
  }

  return {
    app: {
      exit: mocks.exit,
      getPath: () => '/tmp/emdash-recovery-test',
      getVersion: () => '1.2.3',
      quit: mocks.quit,
      relaunch: mocks.relaunch,
    },
    BrowserWindow,
    shell: {
      openPath: mocks.openPath,
      showItemInFolder: mocks.showItemInFolder,
    },
  };
});
vi.mock('@core/features/updates/node/event-host', () => ({
  updateEvents: {
    resolve: () => ({ subscribe: mocks.subscribe }),
  },
}));
vi.mock('@main/bootstrap/core/boot-guard', () => ({
  clearBootFailureMarker: mocks.clearBootFailureMarker,
  requestNormalStart: mocks.requestNormalStart,
}));
vi.mock('@main/host/file-logger', () => ({
  getLogFilePath: () => '/tmp/emdash.log',
}));
vi.mock('@main/host/updates/update-service', () => ({
  updateService: {
    checkForUpdates: mocks.checkForUpdates,
    downloadUpdate: mocks.downloadUpdate,
    getState: () => ({ status: 'idle' }),
    initialize: mocks.initialize,
    isActive: true,
    quitAndInstall: mocks.quitAndInstall,
  },
}));
vi.mock('@main/lib/logger', () => ({
  log: { warn: vi.fn() },
}));

import { focusRecoveryWindow, showRecoveryWindow } from './recovery-window';

it('dispatches every recovery navigation action in the main process', async () => {
  await showRecoveryWindow({ errorMessage: 'forced failure' });

  expect(mocks.navigationListener).toBeDefined();
  const navigate = async (action: string): Promise<void> => {
    const preventDefault = vi.fn();
    await mocks.navigationListener?.({ preventDefault }, `emdash-recovery://${action}`);
    expect(preventDefault).toHaveBeenCalledOnce();
  };

  await navigate('check');
  await vi.waitFor(() => expect(mocks.checkForUpdates).toHaveBeenCalledOnce());

  await navigate('download');
  await vi.waitFor(() => expect(mocks.downloadUpdate).toHaveBeenCalledOnce());

  await navigate('install');
  await vi.waitFor(() => expect(mocks.quitAndInstall).toHaveBeenCalledOnce());

  await navigate('open-logs');
  await vi.waitFor(() => expect(mocks.showItemInFolder).toHaveBeenCalledWith('/tmp/emdash.log'));

  await navigate('restart');
  await vi.waitFor(() => expect(mocks.relaunch).toHaveBeenCalledOnce());
  // "Try again" keeps the failure count; only installing an update clears it.
  expect(mocks.requestNormalStart).toHaveBeenCalledOnce();
  expect(mocks.clearBootFailureMarker).toHaveBeenCalledOnce();
  expect(mocks.exit).toHaveBeenCalledWith(0);

  await navigate('quit');
  await vi.waitFor(() => expect(mocks.quit).toHaveBeenCalledOnce());
});

it('focuses an existing recovery window without creating another one', async () => {
  await showRecoveryWindow({ errorMessage: 'forced failure' });
  mocks.show.mockClear();
  mocks.focus.mockClear();

  focusRecoveryWindow();

  expect(mocks.show).toHaveBeenCalledOnce();
  expect(mocks.focus).toHaveBeenCalledOnce();
});

/**
 * Property: the main window only uses each platform's own window APIs, and the menu bar
 * stays hidden on Windows and Linux.
 *
 * The domain is finite (darwin, win32, linux × the three themes), so every combination is
 * checked against the real `createMainWindow` / `applyNativeTheme` with a fake BrowserWindow
 * that, like Electron, only has `setWindowButtonVisibility` on macOS.
 *
 * Laws, for every platform p:
 *  - focusing the window never calls an API p lacks (a missing method would throw) and runs
 *    the whole focus handler (focus telemetry and the daily-active check); on macOS it shows
 *    the window buttons with `setWindowButtonVisibility(true)`;
 *  - on win32/linux the menu bar is hidden (`setMenuBarVisibility(false)`) and not merely
 *    auto-hidden (no `autoHideMenuBar`, which Alt reveals);
 *  - `applyNativeTheme(t)` changes `nativeTheme.themeSource` only on win32, where emdark,
 *    emlight and system map to dark, light and system.
 *
 * Guards:
 *  - f2f2e3b8c4 focusing the window called the macOS-only `setWindowButtonVisibility` and
 *    threw on Windows/Linux;
 *  - 6ae8d3148e (#2601) the menu bar was only auto-hidden on Windows/Linux, so Alt showed it;
 *  - cef20a5938 (#2827) the theme setting overrode the system appearance on macOS/Linux.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  platform: 'linux' as string,
  windows: [] as unknown[],
  profile: '',
}));
const theme = vi.hoisted(() => ({
  themeSource: 'untouched' as string,
  shouldUseDarkColors: false,
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class BrowserWindow extends EventEmitter {
    webContents = new EventEmitter();
    menuBarVisible = true;
    constructor(readonly options: Record<string, unknown>) {
      super();
      if (env.platform === 'darwin') {
        Object.assign(this, { setWindowButtonVisibility: vi.fn() });
      }
      env.windows.push(this);
    }
    getBounds = () => ({ x: 0, y: 0, width: 1400, height: 900 });
    getNormalBounds = () => this.getBounds();
    setBounds = vi.fn();
    isDestroyed = () => false;
    isVisible = () => true;
    isMaximized = () => false;
    isFullScreen = () => false;
    isMinimized = () => false;
    show = vi.fn();
    hide = vi.fn();
    restore = vi.fn();
    maximize = vi.fn();
    setFullScreen = vi.fn();
    focus = vi.fn();
    setMenuBarVisibility = vi.fn((visible: boolean) => {
      this.menuBarVisible = visible;
    });
    loadURL = vi.fn(async () => {});
  }
  return {
    BrowserWindow,
    app: Object.assign(new EventEmitter(), {
      focus: vi.fn(),
      getPath: () => env.profile,
      getAppPath: () => '',
    }),
    nativeTheme: theme,
    screen: {
      getDisplayMatching: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1600, height: 900 } }),
      getAllDisplays: () => [{ id: 1, workArea: { x: 0, y: 0, width: 1600, height: 900 } }],
      getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1600, height: 900 } }),
    },
  };
});
vi.mock('@/assets/images/emdash/emdash-dev.png?asset', () => ({ default: '' }));
vi.mock('@core/features/workbench/node/event-host', () => ({
  desktopHostEvents: { emit: vi.fn() },
}));
vi.mock('@main/bootstrap/core/boot-report', () => ({ recordWindowVisible: vi.fn() }));
vi.mock('@main/bootstrap/core/boot-status', () => ({ reportBootSuccessSignal: vi.fn() }));
vi.mock('@main/bootstrap/shutdown', () => ({
  watchWindow: vi.fn(),
  shouldAllowWindowClose: () => true,
  isShutdownInProgress: () => false,
}));
vi.mock('@main/host/externalLinks', () => ({ registerExternalLinkHandlers: vi.fn() }));
vi.mock('@main/host/browser/browser-webcontents-registry', () => ({
  browserWebContentsRegistry: {},
}));
vi.mock('@main/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn() } }));
vi.mock('@main/lib/telemetry', () => ({
  telemetryService: { capture: vi.fn(), checkAndReportDailyActiveUser: vi.fn(async () => {}) },
}));
vi.mock('./protocol', () => ({ APP_ORIGIN: 'app://emdash' }));

const { applyNativeTheme, createMainWindow } = await import('./window');
const { telemetryService } = await import('@main/lib/telemetry');

const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterAll(() => Object.defineProperty(process, 'platform', original));

type Fake = {
  options: Record<string, unknown>;
  menuBarVisible: boolean;
  setWindowButtonVisibility?: ReturnType<typeof vi.fn>;
  emit(event: string): void;
};

const NATIVE_THEME = { emdark: 'dark', emlight: 'light', system: 'system' } as const;

describe('main window per platform (exhaustive)', () => {
  it.each(['darwin', 'win32', 'linux'] as const)('%s', (platform) => {
    env.platform = platform;
    Object.defineProperty(process, 'platform', { value: platform });
    env.profile = mkdtempSync(join(tmpdir(), 'emdash-window-platform-'));
    process.getCreationTime = () => Date.now();

    const win = createMainWindow() as unknown as Fake;
    vi.mocked(telemetryService.capture).mockClear();
    vi.mocked(telemetryService.checkAndReportDailyActiveUser).mockClear();
    expect(() => win.emit('focus')).not.toThrow();
    // The focus handler ran to its end, and on macOS it did show the traffic lights.
    expect(telemetryService.capture).toHaveBeenCalledWith('app_window_focused');
    expect(telemetryService.checkAndReportDailyActiveUser).toHaveBeenCalledTimes(1);
    if (platform === 'darwin') {
      expect(win.setWindowButtonVisibility).toHaveBeenCalledWith(true);
    } else {
      expect(win.setWindowButtonVisibility).toBeUndefined();
    }
    if (platform !== 'darwin') {
      expect(win.menuBarVisible).toBe(false);
      expect(win.options.autoHideMenuBar).not.toBe(true);
    }

    for (const t of ['emdark', 'emlight', 'system'] as const) {
      theme.themeSource = 'untouched';
      applyNativeTheme(t as never);
      const want = platform === 'win32' ? NATIVE_THEME[t] : 'untouched';
      expect([t, theme.themeSource]).toEqual([t, want]);
    }
  });
});

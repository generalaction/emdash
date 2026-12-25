import { join } from 'node:path';
import { app, BrowserWindow, nativeTheme, screen } from 'electron';
import devIcon from '@/assets/images/emdash/emdash-dev.png?asset';
import { desktopHostEvents } from '@core/features/workbench/node/event-host';
import { PRODUCT_NAME } from '@core/primitives/app-identity/api/app-identity';
import type { Theme } from '@core/primitives/app-settings/api';
import { recordWindowVisible } from '@main/bootstrap/core/boot-report';
import { reportBootSuccessSignal } from '@main/bootstrap/core/boot-status';
import {
  isShutdownInProgress,
  shouldAllowWindowClose,
  watchWindow,
} from '@main/bootstrap/shutdown';
import { browserWebContentsRegistry } from '@main/host/browser/browser-webcontents-registry';
import {
  hardenBrowserWebviewPreferences,
  stripBrowserWebviewParams,
  validateBrowserWebviewAttach,
} from '@main/host/browser/webview-security';
import { registerExternalLinkHandlers } from '@main/host/externalLinks';
import { log } from '@main/lib/logger';
import { telemetryService } from '@main/lib/telemetry';
import { APP_ORIGIN } from './protocol';
import {
  isUsableBounds,
  MIN_WINDOW_SIZE,
  readWindowPlacement,
  restoreWindowBounds,
  saveWindowPlacement,
  settleBounds,
  type WindowPlacement,
  WINDOWS_INVISIBLE_BORDER,
} from './window-placement';

const placementsBeforeClose = new WeakMap<BrowserWindow, WindowPlacement>();
// How long the window's bounds must stay unchanged before they count as the
// user's normal bounds; longer than the macOS fullscreen animation's frame gaps.
const BOUNDS_SETTLE_MS = 500;
let mainWindow: BrowserWindow | null = null;

export function applyNativeTheme(theme: Theme): void {
  if (process.platform !== 'win32') return;
  nativeTheme.themeSource = theme === 'emdark' ? 'dark' : theme === 'emlight' ? 'light' : 'system';
}

export function createMainWindow(): BrowserWindow {
  const path = join(app.getPath('userData'), 'main-window-placement.json');
  const saved = readWindowPlacement(path);
  const bounds = saved
    ? restoreWindowBounds(
        saved,
        screen.getAllDisplays(),
        screen.getPrimaryDisplay(),
        ...restoreLimits()
      )
    : undefined;
  const win = new BrowserWindow({
    ...(bounds ?? { width: 1400, height: 900 }),
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    title: PRODUCT_NAME,
    // sRGB approximation of the theme --background tokens, so the window that
    // appears before the splash paints is not a white flash. System-theme
    // heuristic: the DB-backed app theme is not readable this early; the
    // splash corrects to the persisted theme as soon as index.html parses.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#111111' : '#fcfcfc',
    // In production, electron-builder injects the icon from the app bundle.
    ...(import.meta.env.DEV && { icon: devIcon }),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      // Required for ESM preload scripts (.mjs)
      sandbox: false,
      // Allow using <webview> in renderer for in‑app browser pane.
      // The webview runs in a separate process; nodeIntegration remains disabled.
      webviewTag: true,
      // app.getAppPath() is stable regardless of which output chunk this module
      // lands in after code splitting. Preload is built to out/preload/index.mjs.
      preload: join(app.getAppPath(), 'out', 'preload', 'index.mjs'),
    },
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 10, y: 10 },
          acceptFirstMouse: true,
        }
      : {}),
    // Linux: go fully frameless and draw our own window controls in the
    // renderer (see WindowControls). Electron's native titleBarOverlay is
    // experimental/inconsistent across desktop environments, so we avoid it —
    // this mirrors how VSCode handles its custom title bar on Linux.
    ...(process.platform === 'linux' ? { frame: false } : {}),
    show: false,
  });
  mainWindow = win;
  // Fullscreen wins when both flags were saved; it returns to the normal
  // bounds, not to a maximized window.
  const restoreFullscreen = saved?.fullscreen === true;
  const restoreMaximized = !restoreFullscreen && saved?.maximized === true;
  // The placement is tracked while the window is visible rather than read back
  // at quit: a hidden or minimized window, and some platforms' maximized
  // windows, no longer report their normal bounds.
  const applied = bounds ?? win.getBounds();
  const tracked = {
    normal: applied,
    maximized: restoreMaximized,
    fullscreen: restoreFullscreen,
  };
  // Startup restoration below maximizes, moves and enters fullscreen on its own;
  // none of its intermediate bounds are the user's.
  let restoring = true;
  // A move or resize taken alone may be a frame of a transition: macOS animates
  // fullscreen for about half a second while isFullScreen() is still false, and
  // Windows moves a window dragged to the top edge just before maximizing it.
  // Record bounds only once they have been still for a moment, and drop pending
  // bounds when a transition starts.
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelSettle = () => {
    clearTimeout(settleTimer);
    settleTimer = undefined;
  };
  const recordNormalBounds = () => {
    settleTimer = undefined;
    if (restoring || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return;
    if (win.isMaximized() || win.isFullScreen()) return;
    const normal = settleBounds(applied, win.getBounds());
    if (isUsableBounds(normal)) tracked.normal = normal;
  };
  const scheduleNormalBounds = () => {
    if (restoring) return;
    cancelSettle();
    settleTimer = setTimeout(recordNormalBounds, BOUNDS_SETTLE_MS);
  };
  const trackState = () => {
    if (restoring || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return;
    tracked.fullscreen = win.isFullScreen();
    tracked.maximized = !tracked.fullscreen && win.isMaximized();
  };
  const onTransition = () => {
    cancelSettle();
    trackState();
  };
  const onReturnToNormal = () => {
    onTransition();
    scheduleNormalBounds();
  };
  win.on('move', scheduleNormalBounds);
  win.on('resize', scheduleNormalBounds);
  win.on('maximize', onTransition);
  win.on('minimize', cancelSettle);
  win.on('enter-full-screen', onTransition);
  win.on('unmaximize', onReturnToNormal);
  win.on('restore', onReturnToNormal);
  win.on('leave-full-screen', onReturnToNormal);
  win.once('closed', cancelSettle);
  win.on('show', () => placementsBeforeClose.delete(win));
  const savePlacement = () => {
    if (win.isDestroyed()) return;
    try {
      // Bounds still settling are not saved: they may be a transition's frame.
      trackState();
      const display = screen.getDisplayMatching(tracked.normal);
      const placement = {
        bounds: tracked.normal,
        displayId: display.id,
        workArea: display.workArea,
        maximized: tracked.maximized,
        fullscreen: tracked.fullscreen,
      };
      placementsBeforeClose.set(win, placement);
      saveWindowPlacement(path, placement);
    } catch (error) {
      log.warn('Could not save main window placement', { error });
    }
  };
  // Closing may hide the window. The shutdown coordinator may also call
  // app.exit() without a window close event.
  win.on('close', savePlacement);
  app.on('before-quit', savePlacement);
  win.once('closed', () => app.off('before-quit', savePlacement));
  watchWindow(mainWindow);
  mainWindow.webContents.once('did-finish-load', () => {
    log.info('boot-timeline', {
      mark: 'window-did-finish-load',
      sinceProcessStartMs: Date.now() - (process.getCreationTime() ?? Date.now()),
    });
    // One of the two boot success signals; the crash-loop marker clears only
    // when the backend chain has also finished (see boot-status).
    reportBootSuccessSignal('window-load');
  });

  if (process.platform !== 'darwin') {
    mainWindow.setMenuBarVisibility(false);
  }

  const rendererUrl = import.meta.env.DEV
    ? process.env.ELECTRON_RENDERER_URL!
    : `${APP_ORIGIN}/index.html`;
  void mainWindow.loadURL(rendererUrl);

  // Route anything outside the renderer origin through the external-link flow
  registerExternalLinkHandlers(mainWindow, rendererUrl);
  registerBrowserWebviewHandlers(mainWindow);

  // Window-first: show immediately with the theme-matching background instead
  // of waiting for ready-to-show. For a module-script page, ready-to-show only
  // fires once the whole renderer bundle has evaluated (DOMContentLoaded waits
  // on deferred scripts), which would hide the window — and the splash — for
  // the full renderer load. Electron's own guidance for complex apps is to
  // show immediately with a backgroundColor; the static splash in index.html
  // paints on top as soon as the HTML parses.
  if (restoreMaximized) win.maximize();
  mainWindow.show();
  if (bounds && restoreMaximized) ensureMaximizedOnDisplay(win, bounds);
  else if (bounds) ensureShownBounds(win, bounds);
  // macOS enters fullscreen as an asynchronous Space transition, which needs a
  // shown window that is already on its display.
  if (restoreFullscreen) win.setFullScreen(true);
  restoring = false;
  const windowVisibleMs = Date.now() - (process.getCreationTime() ?? Date.now());
  log.info('boot-timeline', {
    mark: 'window-visible',
    sinceProcessStartMs: windowVisibleMs,
  });
  recordWindowVisible(windowVisibleMs);

  // Diagnostic only (the window is already visible): marks when the renderer
  // produced its first full frame.
  mainWindow.once('ready-to-show', () => {
    log.info('boot-timeline', {
      mark: 'window-ready-to-show',
      sinceProcessStartMs: Date.now() - (process.getCreationTime() ?? Date.now()),
    });
  });

  // Track window focus for telemetry
  mainWindow.on('focus', () => {
    telemetryService.capture('app_window_focused');
    if (typeof mainWindow?.setWindowButtonVisibility === 'function') {
      mainWindow.setWindowButtonVisibility(true);
    }
    void telemetryService.checkAndReportDailyActiveUser();
  });

  mainWindow.on('blur', () => {
    telemetryService.capture('app_window_unfocused');
  });

  mainWindow.on('close', (event) => {
    if (shouldAllowWindowClose()) return;
    event.preventDefault();
    if (isShutdownInProgress()) return;
    mainWindow?.hide();
  });

  // Keep the renderer's custom window controls (Linux) in sync with the
  // actual maximize state so the maximize/restore icon stays correct.
  mainWindow.on('maximize', () => {
    desktopHostEvents.emit(undefined, {
      type: 'window-maximize-changed',
      maximized: true,
    });
  });
  mainWindow.on('unmaximize', () => {
    desktopHostEvents.emit(undefined, {
      type: 'window-maximize-changed',
      maximized: false,
    });
  });

  // Cleanup reference on close
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  return mainWindow;
}

// macOS may show a window on the display under the pointer, and Windows sizes a
// window for the primary display's scale factor before it reaches a display with
// another one. Neither applies the requested bounds until after the window is
// shown, so reapply them. Linux window managers own placement; Wayland ignores it.
function ensureShownBounds(win: BrowserWindow, bounds: Electron.Rectangle): void {
  if (process.platform === 'linux') return;
  const actual = win.getBounds();
  if (
    actual.x !== bounds.x ||
    actual.y !== bounds.y ||
    actual.width !== bounds.width ||
    actual.height !== bounds.height
  ) {
    win.setBounds(bounds);
  }
}

function ensureMaximizedOnDisplay(win: BrowserWindow, bounds: Electron.Rectangle): void {
  if (process.platform === 'linux') return;
  const target = screen.getDisplayMatching(bounds).id;
  if (screen.getDisplayMatching(win.getBounds()).id === target) return;
  win.unmaximize();
  win.setBounds(bounds);
  win.maximize();
}

function restoreLimits(): [typeof MIN_WINDOW_SIZE, number] {
  return [MIN_WINDOW_SIZE, process.platform === 'win32' ? WINDOWS_INVISIBLE_BORDER : 0];
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

export function showMainWindow(): BrowserWindow {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createMainWindow();
  if (win.isMinimized()) win.restore();
  const hiddenPlacement =
    process.platform !== 'linux' && !win.isVisible() && !win.isMaximized() && !win.isFullScreen()
      ? placementsBeforeClose.get(win)
      : undefined;
  win.show();
  if (hiddenPlacement) {
    ensureShownBounds(
      win,
      restoreWindowBounds(
        hiddenPlacement,
        screen.getAllDisplays(),
        screen.getPrimaryDisplay(),
        ...restoreLimits()
      )
    );
  }
  placementsBeforeClose.delete(win);
  if (process.platform === 'darwin') {
    app.focus({ steal: true });
  } else {
    app.focus();
  }
  win.focus();
  return win;
}

export function isAppFocused(): boolean {
  const windows = BrowserWindow.getAllWindows();
  return windows.some((window) => !window.isDestroyed() && window.isFocused());
}

export function focusAppFromNotification(): BrowserWindow | null {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return null;
  return showMainWindow();
}

function registerBrowserWebviewHandlers(win: BrowserWindow): void {
  win.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    const validation = validateBrowserWebviewAttach(
      params,
      browserWebContentsRegistry.registeredPartitions
    );
    if (!validation.ok) {
      event.preventDefault();
      log.warn('Denied browser webview attachment', {
        reason: validation.reason,
      });
      return;
    }

    hardenBrowserWebviewPreferences(webPreferences);
    stripBrowserWebviewParams(params);
  });

  win.webContents.on('did-attach-webview', (_event, webContents) => {
    if (!browserWebContentsRegistry.handleWebviewAttached(webContents)) {
      log.warn('Closed webview without a registered browser session');
    }
  });
}

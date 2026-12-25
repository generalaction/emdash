import type { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Rectangle } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMainWindow, showMainWindow } from './window';
import { readWindowPlacement } from './window-placement';

type Display = { id: number; workArea: Rectangle };

const primary: Display = { id: 7, workArea: { x: 0, y: 0, width: 1600, height: 900 } };
const external: Display = { id: 8, workArea: { x: 1600, y: 0, width: 1920, height: 1080 } };

const env = vi.hoisted(() => ({
  allowClose: true,
  profile: '',
  displays: [] as Display[],
  // What the platform does to bounds it is given, such as Chromium's DIP
  // rounding at a fractional scale factor.
  report: (bounds: Rectangle): Rectangle => bounds,
  // Where the platform first shows a window, before the app reapplies bounds.
  shownAt: undefined as Rectangle | undefined,
  calls: [] as string[],
  warn: vi.fn(),
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  const matching = (bounds: Rectangle) =>
    env.displays.find(({ workArea: a }) => {
      const x = bounds.x + bounds.width / 2;
      const y = bounds.y + bounds.height / 2;
      return x >= a.x && x < a.x + a.width && y >= a.y && y < a.y + a.height;
    }) ?? env.displays[0];
  class BrowserWindow extends EventEmitter {
    webContents = new EventEmitter();
    bounds: Rectangle;
    visible = false;
    maximized = false;
    fullscreen = false;
    minimized = false;
    constructor(readonly options: Partial<Rectangle>) {
      super();
      const area = env.displays[0].workArea;
      const width = Math.min(options.width ?? 800, area.width);
      const height = Math.min(options.height ?? 600, area.height);
      this.bounds = env.report({
        x: options.x ?? area.x + Math.floor((area.width - width) / 2),
        y: options.y ?? area.y + Math.floor((area.height - height) / 2),
        width,
        height,
      });
    }
    getBounds = () =>
      this.fullscreen || this.maximized ? matching(this.bounds).workArea : this.bounds;
    // Several platforms report the maximized rectangle here; tracking must not
    // depend on it.
    getNormalBounds = () => this.getBounds();
    setBounds = vi.fn((bounds: Rectangle) => {
      env.calls.push('setBounds');
      this.bounds = env.report(bounds);
      // macOS reports the change after the call returns.
      setTimeout(() => this.emit('move'), 0);
    });
    moveTo(bounds: Rectangle) {
      this.bounds = bounds;
      this.emit('move');
      this.emit('resize');
    }
    isDestroyed = () => false;
    isVisible = () => this.visible;
    // Windows reports a minimized window as not maximized.
    isMaximized = () => this.maximized && !this.minimized;
    isFullScreen = () => this.fullscreen;
    isMinimized = () => this.minimized;
    show = vi.fn(() => {
      env.calls.push('show');
      if (!this.visible && env.shownAt) {
        this.bounds = env.shownAt;
        env.shownAt = undefined;
      }
      this.visible = true;
      this.emit('show');
    });
    hide = vi.fn(() => {
      this.visible = false;
    });
    minimize() {
      this.minimized = true;
      this.emit('minimize');
    }
    restore = vi.fn(() => {
      this.minimized = false;
    });
    maximize = vi.fn(() => {
      env.calls.push('maximize');
      this.maximized = true;
      this.emit('maximize');
    });
    unmaximize = vi.fn(() => {
      env.calls.push('unmaximize');
      this.maximized = false;
      this.emit('unmaximize');
    });
    setFullScreen = vi.fn((value: boolean) => {
      env.calls.push(`setFullScreen:${value}`);
      this.fullscreen = value;
      this.emit(value ? 'enter-full-screen' : 'leave-full-screen');
    });
    focus = vi.fn();
    setMenuBarVisibility = vi.fn();
    loadURL = vi.fn(async () => {});
  }
  return {
    BrowserWindow,
    app: Object.assign(new EventEmitter(), {
      focus: vi.fn(),
      getPath: () => env.profile,
      getAppPath: () => '',
    }),
    nativeTheme: {},
    screen: {
      getDisplayMatching: (bounds: Rectangle) => matching(bounds),
      getAllDisplays: () => env.displays,
      getPrimaryDisplay: () => env.displays[0],
    },
  };
});
vi.mock('@/assets/images/emdash/emdash-dev.png?asset', () => ({ default: '' }));
vi.mock('@core/features/workbench/node/event-host', () => ({
  desktopHostEvents: { emit: vi.fn() },
}));
vi.mock('@main/bootstrap/core/boot-report', () => ({
  recordWindowVisible: vi.fn(),
}));
vi.mock('@main/bootstrap/core/boot-status', () => ({
  reportBootSuccessSignal: vi.fn(),
}));
vi.mock('@main/bootstrap/shutdown', () => ({
  watchWindow: vi.fn(),
  shouldAllowWindowClose: () => env.allowClose,
  isShutdownInProgress: () => false,
}));
vi.mock('@main/host/externalLinks', () => ({
  registerExternalLinkHandlers: vi.fn(),
}));
vi.mock('@main/host/browser/browser-webcontents-registry', () => ({
  browserWebContentsRegistry: {},
}));
vi.mock('@main/lib/logger', () => ({ log: { info: vi.fn(), warn: env.warn } }));
vi.mock('@main/lib/telemetry', () => ({ telemetryService: {} }));
vi.mock('./protocol', () => ({ APP_ORIGIN: 'app://emdash' }));

type FakeWindow = ReturnType<typeof createMainWindow> & {
  options: Partial<Rectangle>;
  moveTo(bounds: Rectangle): void;
  minimize(): void;
};

const placementPath = () => join(env.profile, 'main-window-placement.json');
const originalPlatform = process.platform;
const originalGetCreationTime = process.getCreationTime;
const setPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform });
const writePlacement = (placement: object) =>
  writeFileSync(placementPath(), JSON.stringify(placement));

const SETTLE_MS = 500;

function settledMove(win: FakeWindow, bounds: Rectangle): void {
  win.moveTo(bounds);
  vi.advanceTimersByTime(SETTLE_MS);
}

async function emitBeforeQuit(): Promise<void> {
  const { app } = await import('electron');
  (app as unknown as EventEmitter).emit('before-quit');
}

async function quit(win: FakeWindow): Promise<void> {
  await emitBeforeQuit();
  win.emit('close', { preventDefault: vi.fn() });
  win.emit('closed');
}

function launch(): FakeWindow {
  env.calls = [];
  return createMainWindow() as FakeWindow;
}

beforeEach(() => {
  vi.useFakeTimers();
  env.profile = mkdtempSync(join(tmpdir(), 'emdash-relaunch-'));
  env.displays = [primary];
  env.report = (bounds) => bounds;
  env.shownAt = undefined;
  env.allowClose = true;
  env.warn.mockClear();
  setPlatform('linux');
  process.getCreationTime = () => Date.now();
});

afterEach(() => {
  vi.useRealTimers();
  setPlatform(originalPlatform);
  process.getCreationTime = originalGetCreationTime;
  rmSync(env.profile, { recursive: true, force: true });
});

describe('main window relaunch', () => {
  const moved = { x: 120, y: 80, width: 900, height: 600 };

  it('opens a fresh profile at the default size', () => {
    const win = launch();
    expect(win.options).toMatchObject({ width: 1400, height: 900 });
    expect(win.options.x).toBeUndefined();
    win.emit('closed');
  });

  it.each(['close', 'before-quit'] as const)(
    'restores the moved window after %s',
    async (event) => {
      const { app } = await import('electron');
      const first = launch();
      settledMove(first, moved);
      if (event === 'close') first.emit('close', { preventDefault: vi.fn() });
      else await emitBeforeQuit();
      first.emit('closed');
      expect(app.listenerCount('before-quit')).toBe(0);
      const reopened = launch();
      expect(reopened.options).toMatchObject(moved);
      reopened.emit('closed');
    }
  );

  it('restores maximized over the normal bounds and un-maximizes to them', async () => {
    const first = launch();
    settledMove(first, moved);
    first.maximize();
    await quit(first);
    expect(readWindowPlacement(placementPath())).toMatchObject({ bounds: moved, maximized: true });
    const reopened = launch();
    expect(reopened.options).toMatchObject(moved);
    expect(env.calls).toEqual(['maximize', 'show']);
    // Launched straight into maximized, the window still knows its normal bounds.
    await quit(reopened);
    expect(readWindowPlacement(placementPath())).toMatchObject({ bounds: moved, maximized: true });
    const again = launch();
    again.unmaximize();
    expect(again.getBounds()).toEqual(moved);
    again.emit('closed');
  });

  it('enters fullscreen after showing the window and does not also maximize', async () => {
    writePlacement({
      bounds: moved,
      displayId: primary.id,
      workArea: primary.workArea,
      maximized: true,
      fullscreen: true,
    });
    const win = launch();
    expect(win.options).toMatchObject(moved);
    expect(env.calls).toEqual(['show', 'setFullScreen:true']);
    win.setFullScreen(false);
    expect(win.getBounds()).toEqual(moved);
    win.setFullScreen(true);
    await quit(win);
    expect(readWindowPlacement(placementPath())).toMatchObject({
      bounds: moved,
      fullscreen: true,
      maximized: false,
    });
  });

  it('keeps the maximized state of a window minimized from maximized', async () => {
    const win = launch();
    settledMove(win, moved);
    win.maximize();
    win.minimize();
    await quit(win);
    expect(readWindowPlacement(placementPath())).toMatchObject({ bounds: moved, maximized: true });
  });

  it('saves the last placement of a window hidden before quitting', async () => {
    const win = launch();
    settledMove(win, moved);
    win.hide();
    await emitBeforeQuit();
    expect(readWindowPlacement(placementPath())?.bounds).toEqual(moved);
    win.emit('closed');
  });

  it('ignores unusable bounds reported by the platform', async () => {
    const win = launch();
    settledMove(win, moved);
    settledMove(win, { x: 0, y: 0, width: 0, height: 0 });
    await quit(win);
    expect(readWindowPlacement(placementPath())?.bounds).toEqual(moved);
  });

  it('does not drift when the platform rounds the restored bounds', async () => {
    env.report = (b) => ({ x: b.x - 2, y: b.y - 2, width: b.width + 8, height: b.height + 6 });
    let win = launch();
    settledMove(win, moved);
    for (let launchCount = 0; launchCount < 5; launchCount++) {
      await quit(win);
      win = launch();
      expect(win.options).toMatchObject(moved);
    }
    win.emit('closed');
  });

  it('reports a failed save without throwing or leaving a temporary file', async () => {
    // A non-empty directory in place of the file makes the final rename fail.
    mkdirSync(join(placementPath(), 'child'), { recursive: true });
    const win = launch();
    settledMove(win, moved);
    await expect(quit(win)).resolves.toBeUndefined();
    expect(env.warn).toHaveBeenCalledWith('Could not save main window placement', {
      error: expect.any(Error),
    });
    expect(readdirSync(env.profile)).toEqual(['main-window-placement.json']);
  });

  it.each(['win32', 'darwin'] as const)(
    'reapplies the restored bounds on %s when the window first shows elsewhere',
    async (platform) => {
      setPlatform(platform);
      env.displays = [primary, external];
      const onExternal = { x: 1800, y: 100, width: 1000, height: 700 };
      const first = launch();
      settledMove(first, onExternal);
      await quit(first);
      // Windows sizes a new window for the primary display's scale factor;
      // macOS may show it on the display under the pointer.
      env.shownAt = { x: 200, y: 100, width: 1500, height: 800 };
      const reopened = launch();
      expect(reopened.setBounds).toHaveBeenCalledWith(onExternal);
      expect(reopened.getBounds()).toEqual(onExternal);
      reopened.emit('closed');
    }
  );

  it('maximizes on the saved display when the window first shows on another one', async () => {
    setPlatform('darwin');
    env.displays = [primary, external];
    writePlacement({
      bounds: { x: 1800, y: 100, width: 1000, height: 700 },
      displayId: external.id,
      workArea: external.workArea,
      maximized: true,
      fullscreen: false,
    });
    env.shownAt = { x: 200, y: 100, width: 1000, height: 700 };
    const win = launch();
    expect(env.calls).toEqual(['maximize', 'show', 'unmaximize', 'setBounds', 'maximize']);
    expect(win.getBounds()).toEqual(external.workArea);
    vi.advanceTimersByTime(SETTLE_MS);
    // The restoration's own unmaximize on the primary display is not recorded.
    await quit(win);
    expect(readWindowPlacement(placementPath())).toMatchObject({
      bounds: { x: 1800, y: 100, width: 1000, height: 700 },
      displayId: external.id,
      maximized: true,
    });
  });

  it('reopens the same hidden window on the remaining display after unplugging its monitor', () => {
    setPlatform('darwin');
    env.displays = [primary, external];
    env.allowClose = false;
    const win = launch();
    settledMove(win, { x: 1800, y: 100, width: 800, height: 500 });
    const preventDefault = vi.fn();
    win.emit('close', { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(win.isVisible()).toBe(false);
    env.displays = [primary];
    expect(showMainWindow()).toBe(win);
    expect(win.isVisible()).toBe(true);
    expect(win.setBounds).toHaveBeenCalledWith({ x: 400, y: 200, width: 800, height: 500 });
    win.emit('closed');
  });

  it('forgets the pre-close placement once the window is shown another way', () => {
    setPlatform('darwin');
    env.allowClose = false;
    const win = launch();
    settledMove(win, moved);
    win.emit('close', { preventDefault: vi.fn() });
    // For example, the quit confirmation shows the window and is then cancelled.
    win.show();
    const later = { x: 300, y: 200, width: 900, height: 600 };
    settledMove(win, later);
    win.hide();
    showMainWindow();
    expect(win.setBounds).not.toHaveBeenCalled();
    expect(win.getBounds()).toEqual(later);
    win.emit('closed');
  });

  it('does not record the frames of a fullscreen animation', async () => {
    const win = launch();
    settledMove(win, moved);
    // macOS reports growing frames while isFullScreen() is still false.
    win.moveTo({ x: 60, y: 40, width: 1200, height: 760 });
    vi.advanceTimersByTime(SETTLE_MS / 2);
    win.moveTo(primary.workArea);
    vi.advanceTimersByTime(SETTLE_MS / 2);
    win.setFullScreen(true);
    vi.advanceTimersByTime(SETTLE_MS * 2);
    await quit(win);
    expect(readWindowPlacement(placementPath())).toMatchObject({
      bounds: moved,
      fullscreen: true,
    });
  });

  it('does not record the move that precedes maximizing a window dragged to the top', async () => {
    const win = launch();
    settledMove(win, moved);
    win.moveTo({ ...moved, y: 0 });
    win.maximize();
    vi.advanceTimersByTime(SETTLE_MS * 2);
    await quit(win);
    expect(readWindowPlacement(placementPath())).toMatchObject({ bounds: moved, maximized: true });
  });

  it('keeps the last settled bounds when quitting during a transition', async () => {
    const win = launch();
    settledMove(win, moved);
    win.moveTo({ x: 60, y: 40, width: 1200, height: 760 });
    await quit(win);
    expect(readWindowPlacement(placementPath())?.bounds).toEqual(moved);
  });

  it('records bounds after returning to the normal state', async () => {
    const win = launch();
    settledMove(win, moved);
    win.maximize();
    win.unmaximize();
    const later = { x: 300, y: 200, width: 900, height: 600 };
    settledMove(win, later);
    await quit(win);
    expect(readWindowPlacement(placementPath())).toMatchObject({ bounds: later, maximized: false });
  });

  it('restores a window snapped to the left half on Windows unchanged', async () => {
    setPlatform('win32');
    const snapped = { x: -7, y: 0, width: 807, height: 907 };
    const first = launch();
    settledMove(first, snapped);
    await quit(first);
    const reopened = launch();
    expect(reopened.options).toMatchObject(snapped);
    reopened.emit('closed');
  });
});

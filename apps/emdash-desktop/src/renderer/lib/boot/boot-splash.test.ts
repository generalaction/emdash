import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A minimal stand-in for the splash markup in index.html: #boot-splash containing
// #boot-splash-escape (hidden) with the Restart and Open recovery buttons.
function installSplashDom() {
  const escapeAttrs = new Set(['hidden']);
  const splashClasses = new Set<string>();
  const clicks: Record<string, () => void> = {};
  let splashRemoved = false;
  let onBootStuck: () => void = () => {};
  const requestBootEscape = vi.fn(async () => undefined);
  const splash = {
    classList: {
      add: (c: string) => splashClasses.add(c),
      contains: (c: string) => splashClasses.has(c),
    },
    addEventListener: () => {},
    remove: () => {
      splashRemoved = true;
    },
  };
  const escape = {
    hasAttribute: (a: string) => escapeAttrs.has(a),
    removeAttribute: (a: string) => escapeAttrs.delete(a),
  };
  const button = (id: string) => ({
    addEventListener: (_: string, cb: () => void) => {
      clicks[id] = cb;
    },
  });
  const elements: Record<string, unknown> = {
    'boot-splash': splash,
    'boot-splash-escape': escape,
    'boot-splash-restart': button('restart'),
    'boot-splash-recovery': button('recovery'),
  };
  vi.stubGlobal('document', {
    getElementById: (id: string) => (splashRemoved ? null : (elements[id] ?? null)),
  });
  vi.stubGlobal('window', {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    electronAPI: {
      onBootStuck: (cb: () => void) => {
        onBootStuck = cb;
        return () => {};
      },
      requestBootEscape,
    },
  });
  return {
    escapeVisible: () => !splashRemoved && !escapeAttrs.has('hidden'),
    splashUp: () => !splashRemoved && !splashClasses.has('boot-splash-done'),
    clickRestart: () => clicks.restart?.(),
    mainWatchdogFires: () => onBootStuck(),
    requestBootEscape,
  };
}

describe('boot splash escape hatch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.spyOn(performance, 'now').mockReturnValue(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function boot() {
    const dom = installSplashDom();
    const splash = await import('./boot-splash');
    const gate = await import('./splash-gate');
    splash.initBootSplash();
    return { dom, splash, gate };
  }

  it('stall: the backend answered but no condition settles; message and Restart at 60 s', async () => {
    const { dom, splash, gate } = await boot();
    const never = () => new Promise<void>(() => {});
    void gate
      .raceSplashGate([never(), never(), never()], 3000, Promise.resolve())
      .then(() => splash.dismissBootSplash());

    await vi.advanceTimersByTimeAsync(59_999);
    expect(dom.splashUp()).toBe(true);
    expect(dom.escapeVisible()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(dom.splashUp()).toBe(true);
    expect(dom.escapeVisible()).toBe(true);

    dom.clickRestart();
    expect(dom.requestBootEscape).toHaveBeenCalledWith('restart');
  });

  it('slow healthy start past 60 s: the message shows, then clears when the splash lifts', async () => {
    const { dom, splash, gate } = await boot();
    const settlesAt = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    void gate
      .raceSplashGate([settlesAt(64_000), settlesAt(65_000)], 3000, settlesAt(62_000))
      .then(() => splash.dismissBootSplash());

    await vi.advanceTimersByTimeAsync(60_000);
    expect(dom.escapeVisible()).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(dom.splashUp()).toBe(false);
    // The message fades out with the splash and leaves the DOM with it.
    await vi.advanceTimersByTimeAsync(400);
    expect(dom.escapeVisible()).toBe(false);
  });

  it('hang: the main watchdog also fires; one message, the same Restart', async () => {
    const { dom } = await boot();

    await vi.advanceTimersByTimeAsync(60_000);
    dom.mainWatchdogFires();
    dom.mainWatchdogFires();
    expect(dom.escapeVisible()).toBe(true);
    dom.clickRestart();
    expect(dom.requestBootEscape).toHaveBeenCalledTimes(1);
    expect(dom.requestBootEscape).toHaveBeenCalledWith('restart');
  });

  it('a start that lifts before 60 s never shows the message', async () => {
    const { dom, splash } = await boot();

    await vi.advanceTimersByTimeAsync(6_000);
    splash.dismissBootSplash();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(dom.escapeVisible()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Imported statically so loading the terminal module graph happens while the file is
// collected, not inside a test where it counts against the per-test timeout.
import { disposeAllPtys, FrontendPty } from '@core/features/terminals/api/browser/pty/pty';

function noopConnector() {
  return {
    connect: () => () => {},
  };
}

function createPty() {
  return new FrontendPty('retention-session', undefined, undefined, undefined, noopConnector());
}

function createVisibleContainer(): HTMLDivElement {
  const container = document.createElement('div');
  container.setAttribute('data-test-mount', 'true');
  Object.assign(container.style, {
    position: 'fixed',
    top: '0px',
    left: '0px',
    width: '900px',
    height: '500px',
  });
  document.body.appendChild(container);
  return container;
}

async function writeLines(
  terminal: { write(data: string, cb?: () => void): void },
  start: number,
  count: number
): Promise<void> {
  const chunk = Array.from({ length: count }, (_, i) => `line-${start + i}`).join('\r\n') + '\r\n';
  await new Promise<void>((resolve) => terminal.write(chunk, resolve));
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

// A generous deadline, well under the 15 s test timeout, so a regression fails here with a
// message naming the condition instead of hanging until the test times out. It bounds how
// long we wait, not how fast the code must be.
const WAIT_DEADLINE_MS = 10_000;

// Checks once per frame until `check()` holds or the deadline passes. The frame loop stops
// on both outcomes, so nothing keeps running on the shared page after the wait settles.
function waitUntil(what: string, check: () => boolean, lastSeen: () => unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + WAIT_DEADLINE_MS;
    const poll = () => {
      if (check()) {
        resolve();
      } else if (performance.now() >= deadline) {
        reject(
          new Error(
            `Timed out after ${WAIT_DEADLINE_MS} ms waiting for ${what}; last saw ${JSON.stringify(lastSeen())}`
          )
        );
      } else {
        requestAnimationFrame(poll);
      }
    };
    poll();
  });
}

// xterm schedules rendering with requestAnimationFrame, and a render can queue one more
// frame. Once two frames have passed, any render the terminal was going to do has happened.
async function settleRenderFrames(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

function renderService(pty: FrontendPty): { _isPaused: boolean } {
  return (
    pty.terminal as unknown as {
      _core: { _renderService: { _isPaused: boolean } };
    }
  )._core._renderService;
}

describe('terminal retention', () => {
  beforeEach(() => {
    vi.stubGlobal('electronAPI', {
      eventOn: vi.fn(() => () => {}),
      eventSend: vi.fn(),
      invoke: vi.fn(() => Promise.resolve({ success: true, data: null })),
    });

    document.documentElement.style.setProperty('--xterm-bg', '#101010');
    document.documentElement.style.setProperty('--xterm-fg', '#f0f0f0');
    document.documentElement.style.setProperty('--xterm-cursor', '#f0f0f0');
    document.documentElement.style.setProperty('--xterm-cursor-accent', '#101010');
    document.documentElement.style.setProperty('--xterm-selection-bg', '#335577');
    document.documentElement.style.setProperty('--xterm-selection-fg', '#ffffff');
  });

  afterEach(async () => {
    disposeAllPtys();
    document.querySelector('[data-terminal-host="true"]')?.remove();
    document.querySelector('[data-test-mount="true"]')?.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('caps task-terminal scrollback at 10k lines', async () => {
    const pty = createPty();
    expect(pty.terminal.options.scrollback).toBe(10_000);
  });

  it('preserves buffer contents and scroll position across unmount/remount', async () => {
    const pty = createPty();
    const container = createVisibleContainer();
    pty.mount(container);

    await writeLines(pty.terminal, 0, 300);
    const buffer = pty.terminal.buffer.active;
    expect(buffer.baseY).toBeGreaterThan(0);

    pty.terminal.scrollLines(-40);
    const scrolledViewportY = buffer.viewportY;
    expect(scrolledViewportY).toBe(buffer.baseY - 40);

    // Let the terminal reach the parked state and come back, as a tab switch does.
    pty.unmount();
    await waitUntil(
      'the unmounted terminal to pause rendering',
      () => renderService(pty)._isPaused,
      () => ({ isPaused: renderService(pty)._isPaused })
    );
    pty.mount(container);
    await waitUntil(
      'the remounted terminal to resume rendering',
      () => !renderService(pty)._isPaused,
      () => ({ isPaused: renderService(pty)._isPaused })
    );
    await settleRenderFrames();

    expect(buffer.viewportY).toBe(scrolledViewportY);
    expect(buffer.getLine(5)?.translateToString(true)).toBe('line-5');
    expect(buffer.getLine(250)?.translateToString(true)).toBe('line-250');
  });

  it('pauses rendering while parked off-screen and resumes on remount', async () => {
    const pty = createPty();
    const container = createVisibleContainer();

    let renderCount = 0;
    pty.terminal.onRender(() => {
      renderCount += 1;
    });

    pty.mount(container);
    await writeLines(pty.terminal, 0, 10);
    await waitUntil(
      'the mounted terminal to render',
      () => renderCount > 0,
      () => ({ renderCount })
    );
    expect(renderCount).toBeGreaterThan(0);

    pty.unmount();
    // Wait for the IntersectionObserver to observe the off-screen host and
    // pause the render service.
    await waitUntil(
      'the parked terminal to pause rendering',
      () => renderService(pty)._isPaused,
      () => ({ isPaused: renderService(pty)._isPaused })
    );
    expect(renderService(pty)._isPaused).toBe(true);

    renderCount = 0;
    await writeLines(pty.terminal, 10, 50);
    // An unpaused terminal would have rendered these lines by now.
    await settleRenderFrames();
    expect(renderCount).toBe(0);

    pty.mount(container);
    await waitUntil(
      'the remounted terminal to render again',
      () => renderCount > 0,
      () => ({ renderCount, isPaused: renderService(pty)._isPaused })
    );
    expect(renderCount).toBeGreaterThan(0);
    expect(pty.terminal.buffer.active.getLine(30)?.translateToString(true)).toBe('line-30');
  });

  it('does not leak canvases or terminal elements across repeated mount/unmount cycles', async () => {
    const pty = createPty();
    const container = createVisibleContainer();

    pty.mount(container);
    await writeLines(pty.terminal, 0, 20);
    await settleRenderFrames();

    const canvasCount = document.querySelectorAll('canvas').length;
    const xtermElementCount = document.querySelectorAll('.xterm').length;
    expect(xtermElementCount).toBe(1);

    for (let cycle = 0; cycle < 10; cycle += 1) {
      pty.unmount();
      pty.mount(container);
    }
    // The cycles run synchronously, so the IntersectionObserver never sees the terminal
    // parked and rendering is never paused. What the counts below need is for the render
    // work queued by the last mount() to finish.
    await settleRenderFrames();

    expect(document.querySelectorAll('canvas').length).toBe(canvasCount);
    expect(document.querySelectorAll('.xterm').length).toBe(xtermElementCount);
  });

  it('disposes stale binding when overlapping connect() calls race', async () => {
    const cleanups: ReturnType<typeof vi.fn>[] = [];
    const resolvers: Array<() => void> = [];
    const writers: Array<(data: string) => void> = [];
    const pty = new FrontendPty('overlap-connect', undefined, undefined, undefined, {
      connect(terminal) {
        writers.push((data) => terminal.write(data));
        const cleanup = vi.fn();
        cleanups.push(cleanup);
        return new Promise<() => void>((resolve) => {
          resolvers.push(() => resolve(cleanup));
        });
      },
    });

    const write = vi.spyOn(pty.terminal, 'write');
    const first = pty.connect();
    const second = pty.connect();
    writers[0]!('stale output');
    writers[1]!('current output');
    expect(write).toHaveBeenCalledExactlyOnceWith('current output', undefined);

    // Second resolves first, then first resolves late.
    resolvers[1]!();
    await second;
    expect(cleanups[1]).not.toHaveBeenCalled();

    resolvers[0]!();
    await first;
    // Stale first binding must be disposed immediately without touching the live second binding.
    expect(cleanups[0]).toHaveBeenCalledOnce();
    expect(cleanups[1]).not.toHaveBeenCalled();

    pty.dispose();
    expect(cleanups[1]).toHaveBeenCalledOnce();
  });

  it('disposes an in-flight binding if dispose() runs before connect() resolves', async () => {
    const cleanup = vi.fn();
    let resolveConnect!: (off: () => void) => void;
    const pty = new FrontendPty('dispose-during-connect', undefined, undefined, undefined, {
      connect() {
        return new Promise<() => void>((resolve) => {
          resolveConnect = resolve;
        });
      },
    });

    const connecting = pty.connect();
    pty.dispose();
    resolveConnect(cleanup);
    await connecting;

    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('ignores late reset and write callbacks after connect() rejects', async () => {
    let sink!: { reset: () => void; write: (data: string) => void };
    const pty = new FrontendPty('failed-connect-output', undefined, undefined, undefined, {
      connect(terminal) {
        sink = terminal;
        return Promise.reject(new Error('attach failed'));
      },
    });

    const reset = vi.spyOn(pty.terminal, 'reset');
    const write = vi.spyOn(pty.terminal, 'write');
    await expect(pty.connect()).rejects.toThrow('attach failed');

    sink.reset();
    sink.write('stale output');
    expect(reset).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();

    pty.dispose();
  });
});

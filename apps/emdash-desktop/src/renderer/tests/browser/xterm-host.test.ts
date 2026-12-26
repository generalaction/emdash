import { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Imported statically so loading the terminal module graph happens while the file is
// collected, not inside a test where it counts against the per-test timeout.
import { disposeAllPtys, FrontendPty } from '@core/features/terminals/api/browser/pty/pty';
import { getCellMetrics } from '@core/features/terminals/api/browser/pty/xterm-cell-metrics';

function noopConnector() {
  return {
    connect: () => () => {},
  };
}

describe('FrontendPty xterm host', () => {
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens xterm only after its container is connected to the off-screen host', async () => {
    const originalOpen = Terminal.prototype.open;
    const openCall: { parent?: HTMLElement; connected?: boolean } = {};

    vi.spyOn(Terminal.prototype, 'open').mockImplementation(function open(this: Terminal, parent) {
      openCall.parent = parent;
      openCall.connected = parent.isConnected;
      return originalOpen.call(this, parent);
    });

    const frontendPty = new FrontendPty(
      'test-session',
      undefined,
      undefined,
      undefined,
      noopConnector()
    );
    const host = document.querySelector('[data-terminal-host="true"]');
    const metrics = getCellMetrics(frontendPty.terminal);

    expect(host).toBeTruthy();
    expect(openCall.parent).toBe(frontendPty.ownedContainer);
    expect(openCall.connected).toBe(true);
    expect(openCall.parent?.parentElement).toBe(host);
    expect(metrics?.width).toBeGreaterThan(0);
    expect(metrics?.height).toBeGreaterThan(0);
  });

  it('subsequent calls recreate host if the previous host was removed from the DOM', async () => {
    new FrontendPty('test-session', undefined, undefined, undefined, noopConnector());
    document.querySelector('[data-terminal-host="true"]')?.remove();
    const second = new FrontendPty(
      'test-session-2',
      undefined,
      undefined,
      undefined,
      noopConnector()
    );
    const host = document.querySelector('[data-terminal-host="true"]');
    expect(host).toBeTruthy();
    expect(second.ownedContainer.parentElement).toBe(host);
  });
});

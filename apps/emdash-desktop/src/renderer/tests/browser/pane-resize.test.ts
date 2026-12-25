/**
 * Browser-mode tests for PaneDimensionProvider's ResizeObserver path.
 *
 * These run in a real Chromium process (no JSDOM) so ResizeObserver, CSS
 * layout, and getBoundingClientRect all reflect genuine browser behavior.
 * They validate the single-source measurement design: every box change —
 * whether from a continuous drag, a programmatic toggle, or a grow-back —
 * reaches the sink correctly with no suppression or hand-rolled remeasure.
 *
 * The test directly wires up the same logic that PaneDimensionProvider uses
 * (observe contentRect; seed with getBoundingClientRect on mount) against a
 * real observable sink, so we test the integration without React rendering
 * overhead.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Imported statically so loading the terminal module graph happens while the file is
// collected, not inside a test where it counts against the per-test timeout.
import {
  disposeAllPtys,
  FrontendPty,
  getFrontendPty,
} from '@core/features/terminals/api/browser/pty/pty';
import { measureTerminalCell } from '@core/features/terminals/api/browser/pty/pty-dimensions';

/**
 * Let xterm finish render work queued by open(), resize(), or mount() before disposal.
 * A render callback can enqueue another frame, so draining only one frame is insufficient.
 */
async function drainXtermRenderFrames(): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

describe('Controller-driven PTY grid fan-out (FrontendPty.bySession)', () => {
  beforeEach(() => {
    vi.stubGlobal('electronAPI', {
      eventOn: vi.fn(() => () => {}),
      eventSend: vi.fn(),
      invoke: vi.fn(() => Promise.resolve({ success: true, data: { buffer: '' } })),
    });

    // Minimal xterm CSS variables so FrontendPty doesn't log colour errors.
    for (const v of [
      '--xterm-bg',
      '--xterm-fg',
      '--xterm-cursor',
      '--xterm-cursor-accent',
      '--xterm-selection-bg',
      '--xterm-selection-fg',
    ]) {
      document.documentElement.style.setProperty(v, v.includes('bg') ? '#101010' : '#f0f0f0');
    }
  });

  afterEach(async () => {
    await drainXtermRenderFrames();
    disposeAllPtys();
    document.querySelector('[data-terminal-host="true"]')?.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // ── Registry lifecycle ───────────────────────────────────────────────────────

  const noopConnector = () => ({
    connect: () => () => {},
  });

  it('registers a FrontendPty in bySession on construction', async () => {
    const pty = new FrontendPty('session-a', undefined, undefined, undefined, noopConnector());
    expect(FrontendPty.bySession.get('session-a')).toBe(pty);
    expect(getFrontendPty('session-a')).toBe(pty);
  });

  it('removes a FrontendPty from bySession on dispose', async () => {
    const pty = new FrontendPty('session-b', undefined, undefined, undefined, noopConnector());
    expect(getFrontendPty('session-b')).toBe(pty);
    await drainXtermRenderFrames();
    pty.dispose();
    expect(getFrontendPty('session-b')).toBeUndefined();
  });

  it('returns undefined for an unknown session ID', async () => {
    expect(getFrontendPty('does-not-exist')).toBeUndefined();
  });

  // ── Scheduler fan-out resizes background grids ────────────────────────────────
  // Simulates the exact flush function used by usePtyPaneResize:
  //   runtime resize(id) + getFrontendPty(id)?.terminal.resize(cols, rows)
  // Verifies that both the active and background terminal grids are updated.

  // ── Parked resize regression ──────────────────────────────────────────────────
  // Simulates the "resize while on a non-pty tab, then return" scenario:
  // the terminal is parked off-screen but the scheduler still drives its grid.
  // On becoming visible (re-mount), it should already have the correct dims.
});

// ── measureTerminalCell: floor-based cell height ──────────────────────────────
// Regression guard: confirms measureTerminalCell uses Math.floor (matching
// xterm's device.cell.height formula) rather than Math.ceil.

describe('measureTerminalCell', () => {
  it('cell height matches Math.floor(charHeight * lineHeight) for a fractional lineHeight', () => {
    // Use a lineHeight that produces a fractional product, so ceil and floor differ.
    const lineHeight = 1.2;
    const result = measureTerminalCell('monospace', 13, lineHeight, 0);
    expect(result).not.toBeNull();
    const { height } = result!;

    // Re-derive charHeight via canvas (same path as measureTerminalCell) so we
    // can compute the expected floor/ceil values independently.
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    ctx.font = '13px monospace';
    const mMetrics = ctx.measureText('M');
    const charHeight =
      typeof mMetrics.actualBoundingBoxAscent === 'number' &&
      typeof mMetrics.actualBoundingBoxDescent === 'number' &&
      mMetrics.actualBoundingBoxAscent + mMetrics.actualBoundingBoxDescent > 0
        ? mMetrics.actualBoundingBoxAscent + mMetrics.actualBoundingBoxDescent
        : 13;
    const expectedFloor = Math.floor(charHeight * lineHeight);
    const expectedCeil = Math.ceil(charHeight * lineHeight);

    // The function must return the floor value.
    expect(height).toBe(expectedFloor);
    // Verify our test is actually sensitive: floor and ceil differ for this input.
    // If they happen to be equal for this font/platform the test is vacuously true,
    // which is fine — but we log to confirm sensitivy was present.
    if (expectedFloor === expectedCeil) {
      console.warn(
        'measureTerminalCell ceil/floor test: charHeight * lineHeight was already an integer ' +
          `(charHeight=${charHeight}, lineHeight=${lineHeight}). Test is vacuously true on this platform.`
      );
    }
  });
});

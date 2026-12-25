/**
 * Browser-mode tests for measureDimensions() and measureTerminalCell().
 *
 * These run in a real Chromium process via Playwright so getComputedStyle
 * reflects genuine CSS layout and canvas measurements are accurate.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  invalidateCellMetricsCache,
  measureDimensions,
  measureTerminalCell,
} from '@core/features/terminals/api/browser/pty/pty-dimensions';

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeContainer(width: string, height: string): HTMLDivElement {
  const el = document.createElement('div');
  el.style.position = 'absolute';
  el.style.width = width;
  el.style.height = height;
  document.body.appendChild(el);
  return el;
}

// Cell sizes used throughout the suite.  Chosen to give clean integer results.
const CW = 8; // cell width  (px)
const CH = 16; // cell height (px)

// ── Suite ─────────────────────────────────────────────────────────────────────

describe('measureDimensions', () => {
  let container: HTMLDivElement;

  afterEach(() => {
    container?.remove();
  });

  // ── Null / guard conditions ────────────────────────────────────────────────

  it('returns null when cellHeight is 0', () => {
    container = makeContainer('800px', '400px');
    expect(measureDimensions(container, CW, 0)).toBeNull();
  });

  // ── Normal calculation ─────────────────────────────────────────────────────

  it('computes cols and rows from a plain sized container', () => {
    container = makeContainer('800px', '400px');
    const dims = measureDimensions(container, CW, CH);
    expect(dims).toEqual({
      cols: Math.floor(800 / CW), // 100
      rows: Math.floor(400 / CH), // 25
    });
  });

  it('subtracts scrollbarWidth from available width', () => {
    container = makeContainer('800px', '400px');
    const SCROLLBAR = 15;
    const dims = measureDimensions(container, CW, CH, SCROLLBAR);
    expect(dims).toEqual({
      cols: Math.floor((800 - SCROLLBAR) / CW), // 98
      rows: Math.floor(400 / CH), // 25
    });
  });

  it('subtracts per-side padding from the respective axis', () => {
    container = makeContainer('800px', '400px');
    // bottom-only extra inset of 32px (e.g. a context bar).
    const dims = measureDimensions(container, CW, CH, 0, 0, { bottom: 32 });
    expect(dims).toEqual({
      cols: Math.floor(800 / CW), // 100 — width unaffected
      rows: Math.floor((400 - 32) / CH), // 23
    });
  });

  it('combines paddingPx and per-side padding additively', () => {
    container = makeContainer('800px', '400px');
    // paddingPx = 8 → subtracts 8 from all sides; extra bottom = 32
    // availW = 800 - 8 - 8 = 784; availH = 400 - 8 - (8 + 32) = 352
    const dims = measureDimensions(container, CW, CH, 0, 8, { bottom: 32 });
    expect(dims).toEqual({
      cols: Math.floor(784 / CW), // 98
      rows: Math.floor(352 / CH), // 22
    });
  });

  it('clamps cols to MINIMUM_COLS (2) when container is very narrow', () => {
    container = makeContainer('3px', '400px'); // 3 / 8 = 0 → clamp to 2
    const dims = measureDimensions(container, CW, CH);
    expect(dims).not.toBeNull();
    expect(dims!.cols).toBe(2);
  });

  it('clamps rows to MINIMUM_ROWS (1) when container is shorter than one cell', () => {
    container = makeContainer('800px', '10px'); // 10 / 16 = 0 → clamp to 1
    const dims = measureDimensions(container, CW, CH);
    expect(dims).not.toBeNull();
    expect(dims!.rows).toBe(1);
  });

  // ── Height-chain integration ───────────────────────────────────────────────
  // Validates the CSS layout in pane-dimension-provider.tsx:
  //   flex parent → flex child (flex:1) → PaneDimensionProvider wrapper (flex:1 1 0%) → container
  // The container must receive real pixel height via CSS flex distribution.
});

// ── measureTerminalCell — real canvas measurements ───────────────────────────

describe('measureTerminalCell', () => {
  afterEach(() => {
    invalidateCellMetricsCache();
  });

  it('returns positive cell width and height for a monospace font', () => {
    const result = measureTerminalCell('monospace', 13);
    expect(result).not.toBeNull();
    expect(result!.width).toBeGreaterThan(0);
    expect(result!.height).toBeGreaterThan(0);
  });

  it('returns larger cells for a larger font size', () => {
    const small = measureTerminalCell('monospace', 13);
    invalidateCellMetricsCache();
    const large = measureTerminalCell('monospace', 20);
    expect(small).not.toBeNull();
    expect(large).not.toBeNull();
    // Both width and height should grow with font size.
    expect(large!.height).toBeGreaterThan(small!.height);
    expect(large!.width).toBeGreaterThanOrEqual(small!.width);
  });

  it('caches the result for the same inputs', () => {
    const a = measureTerminalCell('monospace', 13);
    const b = measureTerminalCell('monospace', 13);
    // Both calls should return the same (cached) object values.
    expect(a).toEqual(b);
  });
});

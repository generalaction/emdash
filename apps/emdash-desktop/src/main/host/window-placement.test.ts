import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MIN_WINDOW_SIZE,
  readWindowPlacement,
  restoreWindowBounds,
  saveWindowPlacement,
  settleBounds,
  WINDOWS_INVISIBLE_BORDER,
} from './window-placement';

const primary = { id: 1, workArea: { x: 0, y: 24, width: 1280, height: 776 } };
const left = { id: 2, workArea: { x: -1920, y: 0, width: 1920, height: 1080 } };
const saved = {
  bounds: { x: -1600, y: 80, width: 1300, height: 850 },
  displayId: left.id,
  workArea: left.workArea,
  maximized: false,
  fullscreen: false,
};

describe('main window placement', () => {
  it('keeps exact coordinates and size on an attached external display', () => {
    expect(restoreWindowBounds(saved, [primary, left], primary)).toEqual(saved.bounds);
  });

  it('recognizes the same layout after a display identifier changes', () => {
    expect(restoreWindowBounds(saved, [primary, { ...left, id: 3 }], primary)).toEqual(
      saved.bounds
    );
  });

  it('fits the window to the primary work area after unplugging the external display', () => {
    expect(restoreWindowBounds(saved, [primary], primary)).toEqual(primary.workArea);
  });

  it('preserves the relative offset when a display moves', () => {
    const moved = { ...left, workArea: { ...left.workArea, x: 1280 } };
    expect(restoreWindowBounds(saved, [primary, moved], primary)).toEqual({
      ...saved.bounds,
      x: 1600,
    });
  });

  it('keeps a spanning window only while the whole window is reachable', () => {
    const right = { id: 3, workArea: { ...primary.workArea, x: 1280 } };
    const bounds = { x: 800, y: 60, width: 900, height: 600 };
    const span = { ...saved, bounds, displayId: primary.id, workArea: primary.workArea };
    expect(restoreWindowBounds(span, [primary, right], primary)).toEqual(bounds);
    const fitted = { ...bounds, x: 380 };
    expect(restoreWindowBounds(span, [primary], primary)).toEqual(fitted);
    const offset = { ...right, workArea: { ...right.workArea, y: 200 } };
    expect(restoreWindowBounds(span, [primary, primary, offset], primary)).toEqual(fitted);
  });

  it('recovers a window whose title bar is offscreen', () => {
    const bounds = restoreWindowBounds(
      { ...saved, bounds: { ...saved.bounds, y: -500 } },
      [left],
      left
    );
    expect(bounds.y).toBe(0);
  });

  it('round-trips the normal bounds and window mode and tolerates absent or invalid files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'emdash-placement-'));
    const path = join(dir, 'placement.json');
    try {
      expect(readWindowPlacement(path)).toBeUndefined();
      for (const invalid of [
        '{',
        JSON.stringify({ ...saved, bounds: { ...saved.bounds, width: -1 } }),
      ]) {
        writeFileSync(path, invalid);
        expect(readWindowPlacement(path)).toBeUndefined();
      }
      saveWindowPlacement(path, saved);
      const maximized = { ...saved, maximized: true };
      saveWindowPlacement(path, maximized);
      expect(readWindowPlacement(path)).toEqual(maximized);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies the minimum window size before checking that the window is reachable', () => {
    const corner = {
      ...saved,
      bounds: { x: 1279, y: 799, width: 1, height: 1 },
      displayId: primary.id,
      workArea: primary.workArea,
    };
    expect(restoreWindowBounds(corner, [primary], primary)).toEqual({
      x: 1280 - MIN_WINDOW_SIZE.width,
      y: 800 - MIN_WINDOW_SIZE.height,
      ...MIN_WINDOW_SIZE,
    });
  });

  it('caps the minimum size to a work area smaller than it', () => {
    const small = { id: 1, workArea: { x: 0, y: 0, width: 640, height: 480 } };
    const tiny = { ...saved, bounds: { x: 10, y: 10, width: 1, height: 1 } };
    expect(restoreWindowBounds(tiny, [small], small)).toEqual({
      x: 0,
      y: 0,
      width: 640,
      height: 480,
    });
  });

  it('fits a window into a lowered resolution on the same display', () => {
    const before = { ...saved, displayId: primary.id, workArea: primary.workArea };
    const lowered = { id: primary.id, workArea: { x: 0, y: 24, width: 1024, height: 676 } };
    expect(
      restoreWindowBounds(
        { ...before, bounds: { x: 600, y: 250, width: 650, height: 500 } },
        [lowered],
        lowered
      )
    ).toEqual({ x: 324, y: 200, width: 700, height: 500 });
  });

  it('keeps a window on a display above the primary display', () => {
    const above = { id: 4, workArea: { x: 0, y: -1080, width: 1920, height: 1080 } };
    const bounds = { x: 100, y: -1000, width: 1200, height: 800 };
    const onAbove = { ...saved, bounds, displayId: above.id, workArea: above.workArea };
    expect(restoreWindowBounds(onAbove, [primary, above], primary)).toEqual(bounds);
    expect(restoreWindowBounds(onAbove, [primary], primary)).toEqual({
      x: 40,
      y: 24,
      width: 1200,
      height: 776,
    });
  });

  it('shrinks absurd saved sizes into the work area', () => {
    const huge = { ...saved, bounds: { x: 0, y: 0, width: 100_000, height: 100_000 } };
    expect(restoreWindowBounds(huge, [primary], primary)).toEqual(primary.workArea);
  });

  it('rejects zero, fractional, non-finite and missing values in a placement file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'emdash-placement-'));
    const path = join(dir, 'placement.json');
    try {
      for (const bounds of [
        { ...saved.bounds, width: 0 },
        { ...saved.bounds, height: 0.5 },
        { ...saved.bounds, x: null },
        { x: 1, y: 2 },
      ]) {
        writeFileSync(path, JSON.stringify({ ...saved, bounds }));
        expect(readWindowPlacement(path)).toBeUndefined();
      }
      writeFileSync(path, JSON.stringify({ ...saved, fullscreen: 'yes' }));
      expect(readWindowPlacement(path)).toBeUndefined();
      writeFileSync(path, '1e999');
      expect(readWindowPlacement(path)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never replaces a good file with unusable bounds and leaves no temporary file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'emdash-placement-'));
    const path = join(dir, 'placement.json');
    try {
      saveWindowPlacement(path, saved);
      expect(() =>
        saveWindowPlacement(path, { ...saved, bounds: { x: 0, y: 0, width: 0, height: 0 } })
      ).toThrow();
      expect(readWindowPlacement(path)).toEqual(saved);
      expect(readdirSync(dir)).toEqual(['placement.json']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates the missing profile directory and cleans up after a failed write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'emdash-placement-'));
    try {
      const nested = join(dir, 'new-profile', 'placement.json');
      saveWindowPlacement(nested, saved);
      expect(readWindowPlacement(nested)).toEqual(saved);
      // A directory where the file should be makes the final rename fail.
      const blocked = join(dir, 'blocked');
      saveWindowPlacement(join(blocked, 'x'), saved);
      expect(() => saveWindowPlacement(blocked, saved)).toThrow();
      expect(readdirSync(dir).sort()).toEqual(['blocked', 'new-profile']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps bounds the app applied when the platform reports them back with rounding', () => {
    const applied = { x: 100, y: 100, width: 800, height: 600 };
    expect(settleBounds(applied, { x: 98, y: 98, width: 808, height: 606 })).toBe(applied);
    const moved = { x: 160, y: 100, width: 800, height: 600 };
    expect(settleBounds(applied, moved)).toBe(moved);
    const resized = { x: 100, y: 100, width: 900, height: 600 };
    expect(settleBounds(applied, resized)).toBe(resized);
  });

  it('keeps a window snapped on Windows, whose bounds include the invisible border', () => {
    const area = { x: 0, y: 0, width: 1280, height: 760 };
    const display = { id: 1, workArea: area };
    // Measured on Windows Server 2022 at 100%: Win+Left reports these bounds.
    const snapped = { x: -7, y: 0, width: 714, height: 767 };
    const placement = { ...saved, bounds: snapped, displayId: 1, workArea: area };
    expect(
      restoreWindowBounds(placement, [display], display, MIN_WINDOW_SIZE, WINDOWS_INVISIBLE_BORDER)
    ).toEqual(snapped);
    // Without the border allowance the window is pulled 7 px in and shortened.
    expect(restoreWindowBounds(placement, [display], display)).toEqual({
      x: 0,
      y: 0,
      width: 714,
      height: 760,
    });
    // The allowance never lets the title bar go above the work area.
    const raised = { ...placement, bounds: { ...snapped, y: -7 } };
    expect(
      restoreWindowBounds(raised, [display], display, MIN_WINDOW_SIZE, WINDOWS_INVISIBLE_BORDER).y
    ).toBe(0);
  });
});

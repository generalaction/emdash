import { readFileSync } from 'node:fs';
import type { Display, Rectangle } from 'electron';
import { z } from 'zod';
import { writeFileAtomically } from '@main/lib/atomic-file';

/**
 * Width of the invisible resize border Windows includes in window bounds on the
 * left, right and bottom: 7 px at 100% scaling, with margin for rounding.
 */
export const WINDOWS_INVISIBLE_BORDER = 8;

/** The main window's `minWidth` and `minHeight`. */
export const MIN_WINDOW_SIZE = { width: 700, height: 500 } as const;

// Chromium converts window bounds between DIPs and pixels with enclosing
// rectangles, so at fractional scale factors a window created or resized to
// some bounds reports slightly different bounds back. Measured on X11 at a
// 1.047 scale factor: 800x600 reads back as 804x604 (Electron 40) or 808x606
// at x - 2 (Electron 45). Saving those as-is grows the window on every launch.
const ROUNDING_POSITION_TOLERANCE = 4;
const ROUNDING_SIZE_TOLERANCE = 10;

const rectangle = z.object({
  x: z.number().int(),
  y: z.number().int(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const placement = z.object({
  bounds: rectangle,
  displayId: z.number().int(),
  workArea: rectangle,
  maximized: z.boolean(),
  fullscreen: z.boolean(),
});

export type WindowPlacement = z.infer<typeof placement>;
type WindowDisplay = Pick<Display, 'id' | 'workArea'>;

export function readWindowPlacement(path: string): WindowPlacement | undefined {
  try {
    return placement.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/** Throws without writing when `state` would not read back as a placement. */
export function saveWindowPlacement(path: string, state: WindowPlacement): void {
  writeFileAtomically(path, JSON.stringify(placement.parse(state)));
}

export function isUsableBounds(bounds: Rectangle): boolean {
  return rectangle.safeParse(bounds).success;
}

/**
 * Returns `applied` when `actual` differs from it only by Chromium's DIP
 * rounding, so bounds the app set itself are saved unchanged.
 */
export function settleBounds(applied: Rectangle, actual: Rectangle): Rectangle {
  const close = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance;
  return close(applied.x, actual.x, ROUNDING_POSITION_TOLERANCE) &&
    close(applied.y, actual.y, ROUNDING_POSITION_TOLERANCE) &&
    close(applied.width, actual.width, ROUNDING_SIZE_TOLERANCE) &&
    close(applied.height, actual.height, ROUNDING_SIZE_TOLERANCE)
    ? applied
    : actual;
}

// Within each vertical strip between display edges, the available y intervals
// are constant. Check their union so mirrored displays cannot hide a gap.
function fullyVisible(bounds: Rectangle, displays: readonly WindowDisplay[]): boolean {
  const right = bounds.x + bounds.width;
  const bottom = bounds.y + bounds.height;
  const areas = displays.map(({ workArea }) => workArea).sort((a, b) => a.y - b.y);
  const edges = areas
    .flatMap((area) => [area.x, area.x + area.width])
    .filter((x) => x > bounds.x && x < right);
  const cuts = [...new Set([bounds.x, ...edges, right])].sort((a, b) => a - b);
  for (let i = 1; i < cuts.length; i++) {
    let coveredY = bounds.y;
    for (const area of areas) {
      if (area.x <= cuts[i - 1] && area.x + area.width >= cuts[i] && area.y <= coveredY) {
        coveredY = Math.max(coveredY, area.y + area.height);
      }
    }
    if (coveredY < bottom) return false;
  }
  return true;
}

export function restoreWindowBounds(
  saved: WindowPlacement,
  displays: readonly WindowDisplay[],
  primary: WindowDisplay,
  minimum: { width: number; height: number } = MIN_WINDOW_SIZE,
  invisibleBorder = 0
): Rectangle {
  const original = saved.workArea;
  const sameArea = (area: Rectangle) =>
    area.x === original.x &&
    area.y === original.y &&
    area.width === original.width &&
    area.height === original.height;
  const display =
    displays.find(({ id }) => id === saved.displayId) ??
    displays.find(({ workArea }) => sameArea(workArea));
  const area = display?.workArea ?? primary.workArea;
  // The window cannot be smaller than its minimum size, so check and fit the
  // size it will actually get. A tiny saved size would otherwise pass the
  // visibility check and then grow offscreen from its saved corner.
  const bounds = {
    ...saved.bounds,
    width: Math.max(saved.bounds.width, Math.min(minimum.width, area.width)),
    height: Math.max(saved.bounds.height, Math.min(minimum.height, area.height)),
  };
  // Windows counts an invisible resize border on the left, right and bottom
  // as part of the bounds, so a snapped window extends past its work area.
  const visible = {
    x: bounds.x + invisibleBorder,
    y: bounds.y,
    width: bounds.width - 2 * invisibleBorder,
    height: bounds.height - invisibleBorder,
  };
  // Preserve deliberate tiling and windows spanning adjacent displays.
  if (display && sameArea(area) && fullyVisible(visible, displays)) {
    return bounds;
  }

  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  const offsetX = display ? bounds.x - original.x : Math.floor((area.width - width) / 2);
  const offsetY = display ? bounds.y - original.y : Math.floor((area.height - height) / 2);
  return {
    x: area.x + Math.max(0, Math.min(offsetX, area.width - width)),
    y: area.y + Math.max(0, Math.min(offsetY, area.height - height)),
    width,
    height,
  };
}

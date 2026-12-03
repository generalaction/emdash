/**
 * Property: the terminal grid is sized only for room that exists, and it fits that room.
 *
 * For every container size, cell size, uniform and per-side padding and scrollbar width
 * (finite, cells larger than zero), with availW / availH the room left after insets:
 *   - the result is null exactly when there is no room (availW <= 0 or availH <= 0);
 *   - otherwise cols and rows are integers, cols >= 2, rows >= 1, and the grid fits:
 *     cols * cellWidth <= availW whenever two columns fit, likewise rows;
 *     one more column (row) would not fit.
 *
 * Guards:
 *   0c81654d50  (PR #3140) a zero or negative available width still produced a 2-column grid,
 *               so a collapsed pane resized its PTY to a nonsense width
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { computeGridDimensions } from '../../api/browser/pty/pty-dimensions';

const px = fc.double({ min: -50, max: 3000, noNaN: true });
const inset = fc.double({ min: 0, max: 200, noNaN: true });
const cell = fc.double({ min: 0.5, max: 40, noNaN: true });

describe('computeGridDimensions (property)', () => {
  it('sizes a grid only for room that exists, and the grid fits it', () => {
    fc.assert(
      fc.property(
        fc.record({
          widthPx: px,
          heightPx: px,
          cellWidth: cell,
          cellHeight: cell,
          paddingPx: inset,
          padding: fc.record({ top: inset, right: inset, bottom: inset, left: inset }),
          scrollbarWidth: fc.double({ min: 0, max: 30, noNaN: true }),
        }),
        (input) => {
          const { widthPx, heightPx, cellWidth, cellHeight, paddingPx, padding } = input;
          const availW =
            widthPx -
            input.scrollbarWidth -
            (paddingPx + padding.left) -
            (paddingPx + padding.right);
          const availH = heightPx - (paddingPx + padding.top) - (paddingPx + padding.bottom);
          const result = computeGridDimensions(input);
          if (availW <= 0 || availH <= 0) {
            expect(result).toBeNull();
            return;
          }
          expect(result).not.toBeNull();
          const { cols, rows } = result!;
          expect(Number.isInteger(cols) && Number.isInteger(rows)).toBe(true);
          expect(cols).toBeGreaterThanOrEqual(2);
          expect(rows).toBeGreaterThanOrEqual(1);
          if (availW >= 2 * cellWidth) {
            expect(cols * cellWidth).toBeLessThanOrEqual(availW);
            expect((cols + 1) * cellWidth).toBeGreaterThan(availW);
          }
          if (availH >= cellHeight) {
            expect(rows * cellHeight).toBeLessThanOrEqual(availH);
            expect((rows + 1) * cellHeight).toBeGreaterThan(availH);
          }
        }
      )
    );
  });
});

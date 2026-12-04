/**
 * Property: PTY resizes follow the grid at once, coalesce bursts, and end on the last size.
 *
 * For every sequence of resize requests at any spacing (bursts and pauses):
 *   - a request after a quiet window (no request and no flush in the last window) reaches the PTY
 *     at once, so
 *     the PTY's size changes together with the grid;
 *   - two resizes never reach the PTY less than a window apart (a burst is coalesced into its
 *     first and its last value);
 *   - once the requests stop and a window passes, the last value the PTY got is the last value
 *     requested, and a lone request reaches it exactly once.
 *
 * Guards:
 *   4ad61749f0  (#2521) PTY resizes lagged the grid by a whole debounce window (pure trailing
 *               debounce)
 *   fb6f6a5b8c  (#2521) a request right after a trailing flush flushed again at once, so the
 *               PTY was resized twice within a window
 *   0d82ab966f  (#963) every resize of a panel drag reached the PTY (no coalescing); the fix's
 *               other half, skipping a resize to the same size in the old ptyManager, has no
 *               counterpart today and is not claimed
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { createResizeScheduler } from './resize-scheduler';

const WINDOW_MS = 50;

describe('createResizeScheduler (property)', () => {
  it('flushes on the leading edge, coalesces bursts, and ends on the last size', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(), fc.integer({ min: 0, max: 3 * WINDOW_MS })), {
          minLength: 1,
          maxLength: 30,
        }),
        (requests) => {
          vi.useFakeTimers();
          try {
            const t0 = Date.now();
            const flushed: Array<{ value: number; at: number }> = [];
            const scheduler = createResizeScheduler<number>(
              (value) => flushed.push({ value, at: Date.now() - t0 }),
              WINDOW_MS
            );
            try {
              let lastRequest = -Infinity;
              for (const [value, gap] of requests) {
                vi.advanceTimersByTime(gap);
                const now = Date.now() - t0;
                const lastFlush = flushed.at(-1)?.at ?? -Infinity;
                const before = flushed.length;
                scheduler.schedule(value);
                const quiet = now - lastFlush >= WINDOW_MS && now - lastRequest >= WINDOW_MS;
                lastRequest = now;
                if (quiet) {
                  expect(flushed.length, `request at ${now} did not reach the PTY at once`).toBe(
                    before + 1
                  );
                }
              }
              vi.advanceTimersByTime(10 * WINDOW_MS);
              for (let i = 1; i < flushed.length; i += 1) {
                expect(
                  flushed[i]!.at - flushed[i - 1]!.at,
                  'two resizes within one window'
                ).toBeGreaterThanOrEqual(WINDOW_MS);
              }
              expect(flushed.at(-1)?.value).toBe(requests.at(-1)![0]);
              if (requests.length === 1) expect(flushed.length).toBe(1);
            } finally {
              scheduler.cancel();
            }
          } finally {
            vi.useRealTimers();
          }
        }
      )
    );
  });
});

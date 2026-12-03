// @vitest-environment jsdom
/**
 * Law: for any import duration and outcome, and any unmount time, `onComplete` fires exactly once,
 * COMPLETE_DELAY_MS (1 s) after both the import has resolved successfully and the 4 s progress
 * animation has ended; it never fires for a failed or throwing import, nor after unmount.
 *
 * Unmounts between the end of the animation and the import resolving are not covered here.
 *
 * Covers a regression caught before release: 8866320086 (#1764, the import step could advance
 * immediately or re-fire completion), which fixed the onboarding step added two commits earlier.
 */
import fc from 'fast-check';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { useImportProgress } from './useImportProgress';

/**
 * Scenario runner for useImportProgress properties: one import of a given duration and outcome,
 * an optional unmount, and fake time advanced in fixed steps until well past the due time.
 */
const ANIMATION_MS = 4000;
const COMPLETE_DELAY_MS = 1000;
/** One animation frame of slack: the animation ends on the first frame at or past 4 s. */
const FRAME_SLACK_MS = 40;

type ImportScenario = {
  importMs: number;
  outcome: 'success' | 'failure' | 'throw';
  unmountAtMs: number | undefined;
  stepMs: number;
};

const importScenarioArb: fc.Arbitrary<ImportScenario> = fc
  .record({
    importMs: fc.integer({ min: 0, max: 8000 }),
    outcome: fc.constantFrom('success' as const, 'failure' as const, 'throw' as const),
    // Unmount anywhere, or close to the due time, where the completion timer is pending.
    unmount: fc.option(
      fc.oneof(
        fc.record({ at: fc.integer({ min: 0, max: 12000 }), nearDue: fc.constant(false) }),
        fc.record({ at: fc.integer({ min: -300, max: 1300 }), nearDue: fc.constant(true) })
      ),
      { nil: undefined }
    ),
    stepMs: fc.constantFrom(16, 250, 1000),
  })
  .map(({ importMs, outcome, unmount, stepMs }) => ({
    importMs,
    outcome,
    stepMs,
    unmountAtMs:
      unmount === undefined
        ? undefined
        : unmount.nearDue
          ? Math.max(0, Math.max(importMs, ANIMATION_MS) + unmount.at)
          : unmount.at,
  }));

/**
 * True when the unmount can land after the progress animation ended but before the import
 * resolved: the window the property does not cover.
 */
function unmountsBetweenAnimationEndAndImport(scenario: ImportScenario): boolean {
  const { unmountAtMs, importMs, stepMs } = scenario;
  if (unmountAtMs === undefined) return false;
  return unmountAtMs < importMs + stepMs && unmountAtMs + stepMs >= ANIMATION_MS - FRAME_SLACK_MS;
}

async function runImportScenario({
  importMs,
  outcome,
  unmountAtMs,
  stepMs,
}: ImportScenario): Promise<void> {
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'Date',
      'performance',
    ],
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  let mounted = true;
  let unmountedAt = Infinity;
  try {
    const start = Date.now();
    const completions: number[] = [];
    let run: ReturnType<typeof useImportProgress>['run'] | undefined;
    function Harness() {
      run = useImportProgress().run;
      return null;
    }
    await act(async () => root.render(createElement(Harness)));
    const action = () =>
      new Promise<{ success: boolean; error?: string }>((resolve, reject) => {
        setTimeout(() => {
          if (outcome === 'throw') reject(new Error('boom'));
          else resolve({ success: outcome === 'success', error: 'nope' });
        }, importMs);
      });
    await act(async () => {
      void run!(action, { onComplete: () => completions.push(Date.now() - start) });
    });
    const horizon = Math.max(importMs, ANIMATION_MS) + COMPLETE_DELAY_MS + 2000;
    while (Date.now() - start < horizon) {
      const elapsed = Date.now() - start;
      if (mounted && unmountAtMs !== undefined && elapsed >= unmountAtMs) {
        await act(async () => root.unmount());
        mounted = false;
        unmountedAt = elapsed;
      }
      // Stop exactly at the unmount time when it falls inside this step, so a timer due later
      // in the step cannot fire before the unmount it should have been cancelled by.
      const untilUnmount =
        mounted && unmountAtMs !== undefined && unmountAtMs > elapsed
          ? unmountAtMs - elapsed
          : stepMs;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(Math.min(stepMs, untilUnmount));
      });
    }

    const due = Math.max(importMs, ANIMATION_MS) + COMPLETE_DELAY_MS;
    if (outcome !== 'success') {
      expect(completions, 'failed import never completes').toEqual([]);
    } else if (unmountedAt > due + FRAME_SLACK_MS) {
      expect(completions, 'completes exactly once').toHaveLength(1);
    } else {
      expect(completions.length).toBeLessThanOrEqual(1);
    }
    for (const at of completions) {
      expect(at, 'not before both finished plus the delay').toBeGreaterThanOrEqual(due);
      expect(at, 'within a frame of the due time').toBeLessThanOrEqual(due + FRAME_SLACK_MS);
      // Timers due exactly at the unmount time run before it (the advance reaches them first).
      expect(at, 'never after unmount').toBeLessThanOrEqual(unmountedAt);
    }
  } finally {
    if (mounted) await act(async () => root.unmount());
    vi.useRealTimers();
  }
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('useImportProgress completion (property)', () => {
  const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

  it(
    'completes once, a second after both import and animation finish, never after unmount',
    { timeout },
    async () => {
      // runImportScenario installs fake timers per run and restores them in a finally.
      onTestFinished(() => {
        vi.useRealTimers();
      });
      await fc.assert(
        fc.asyncProperty(
          importScenarioArb.filter((scenario) => !unmountsBetweenAnimationEndAndImport(scenario)),
          runImportScenario
        ),
        { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
      );
    }
  );
});

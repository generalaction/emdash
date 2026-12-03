// @vitest-environment jsdom
/**
 * Law: for any import duration and outcome, and any unmount time, `onComplete` fires exactly once,
 * COMPLETE_DELAY_MS (1 s) after both the import has resolved successfully and the 4 s progress
 * animation has ended; it never fires for a failed or throwing import, nor after unmount.
 *
 * Unmounts between the end of the animation and the import resolving are excluded here: that
 * window is a live bug, kept in useImportProgress.counterexample.test.ts.
 *
 * Guards no shipped fix. 8866320086 (the import step could advance immediately or re-fire
 * completion) fixed the onboarding step added two commits earlier (41540407cd) on the unmerged v1
 * branch (#1764), with no release in between, so it is not claimed.
 */
import fc from 'fast-check';
import { describe, it, onTestFinished, vi } from 'vitest';
import {
  importScenarioArb,
  runImportScenario,
  unmountsBetweenAnimationEndAndImport,
} from './testing/import-progress-scenario';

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

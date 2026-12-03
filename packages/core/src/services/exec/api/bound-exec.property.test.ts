/**
 * Property test: a child process's stderr never stalls an exec.
 *
 * Law: for every amount written to stderr (from nothing to several pipe buffers, within
 * `maxBuffer`) and to stdout, `execBuffer` returns stdout byte for byte: a large stderr never
 * leaves the child blocked on a full pipe. (A stalled exec fails the test by its time limit.)
 *
 * Guards:
 * - 0054373749 fix(diff): address image diff review feedback (#1932): stderr of the blob read
 *   was never drained, so a chatty `git cat-file` hung the image diff.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createBoundExec } from './bound-exec';

// Slow property: the time limit follows agents/workflows/testing.md.
const timeoutMs = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
// About 50 cases fit in the run-time budget, so that is the default; a run count set
// through FC_NUM_RUNS (anything other than the global default of 100) still applies.
const RUN_COUNT = (fc.readConfigureGlobal().numRuns ?? 100) === 100 ? { numRuns: 50 } : {};

const exec = createBoundExec({ file: 'sh', cwd: process.cwd() });

describe('BoundExec stderr', () => {
  it.skipIf(process.platform === 'win32')(
    'settles whatever the child writes to stderr',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 0, max: 300_000 }),
          fc.integer({ min: 0, max: 50_000 }),
          async (stderrBytes, stdoutBytes) => {
            const script = `head -c ${stderrBytes} /dev/zero | tr '\\0' e >&2; head -c ${stdoutBytes} /dev/zero | tr '\\0' o`;
            const { stdout } = await exec.execBuffer(['-c', script], { maxBuffer: 1_000_000 });
            expect(stdout.length).toBe(stdoutBytes);
            expect(stdout.every((b) => b === 0x6f)).toBe(true);
          }
        ),
        { ...RUN_COUNT, interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );
});

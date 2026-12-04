/**
 * Property tests for pull request check classification and ordering.
 *
 * Laws, over GitHub's check status and conclusion enums (any letter case) plus null and unknown
 * values, and any start/completion timestamps (including missing and unparsable ones):
 * 1. A check whose status is not finished (REQUESTED, QUEUED, IN_PROGRESS, WAITING, PENDING) is
 *    pending whatever its conclusion; a finished failing conclusion (FAILURE, TIMED_OUT,
 *    ACTION_REQUIRED, STARTUP_FAILURE) is a failure; only SUCCESS is a pass.
 * 2. The summary's buckets add up to the total, and completed = total - pending.
 * 3. Sorting by latest returns the same checks, newest start (or completion) first, checks
 *    without a usable time last.
 *
 * Guards:
 * - cd4cd19f18 fix(pull-requests): classify missing GitHub check states (#3129).
 * - f97b619d74 fix(pull-requests): order check runs by latest (#2910).
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { CheckRun } from './types';
import { computeCheckBucket, computeCheckRunsSummary, sortCheckRunsByLatest } from './utils';

const UNFINISHED = ['REQUESTED', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING'];
const FAILING = ['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];
const CONCLUSIONS = [...FAILING, 'SUCCESS', 'NEUTRAL', 'CANCELLED', 'SKIPPED', 'STALE'];

const anyCase = (value: string) =>
  fc.constantFrom(value, value.toLowerCase(), value[0] + value.slice(1).toLowerCase());

const status = fc.oneof(
  fc.constantFrom(...UNFINISHED, 'COMPLETED').chain(anyCase),
  fc.constant(null),
  fc.constantFrom('', 'SOMETHING_NEW')
);
const conclusion = fc.oneof(
  fc.constantFrom(...CONCLUSIONS).chain(anyCase),
  fc.constant(null),
  fc.constant('SOMETHING_NEW')
);
const time = fc.oneof(
  fc
    .integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 })
    .map((ms) => new Date(ms).toISOString()),
  fc.constant(undefined),
  fc.constant('not a date')
);

const check: fc.Arbitrary<CheckRun> = fc
  .record({
    name: fc.string({ maxLength: 5 }),
    status,
    conclusion,
    startedAt: time,
    completedAt: time,
  })
  .map((c) => c as unknown as CheckRun);

function timeOf(c: CheckRun): number {
  const t = Date.parse(c.startedAt ?? c.completedAt ?? '');
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

describe('check runs', () => {
  it('classify unfinished as pending, failing conclusions as failed and only success as passed', () => {
    fc.assert(
      fc.property(check, (c) => {
        const bucket = computeCheckBucket(c);
        const s = c.status?.toUpperCase() ?? '';
        const k = c.conclusion?.toUpperCase() ?? null;
        if (UNFINISHED.includes(s)) expect(bucket).toBe('pending');
        else if (k !== null && FAILING.includes(k)) expect(bucket).toBe('fail');
        expect(bucket === 'pass').toBe(!UNFINISHED.includes(s) && k === 'SUCCESS');
      })
    );
  });

  it('summarise into buckets that add up', () => {
    fc.assert(
      fc.property(fc.array(check, { maxLength: 8 }), (checks) => {
        const s = computeCheckRunsSummary(checks);
        expect(s.total).toBe(checks.length);
        expect(s.passed + s.failed + s.pending + s.skipped + s.cancelled).toBe(s.total);
        expect(s.completed).toBe(s.total - s.pending);
      })
    );
  });

  it('sort newest first and keep every check', () => {
    fc.assert(
      fc.property(fc.array(check, { maxLength: 8 }), (checks) => {
        const sorted = sortCheckRunsByLatest(checks);
        expect([...sorted].sort(byName)).toEqual([...checks].sort(byName));
        for (let i = 1; i < sorted.length; i++) {
          expect(timeOf(sorted[i - 1]!)).toBeGreaterThanOrEqual(timeOf(sorted[i]!));
        }
      })
    );
  });
});

function byName(a: CheckRun, b: CheckRun): number {
  return JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0;
}

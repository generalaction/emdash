import { describe, expect, it } from 'vitest';
import { assertValidCronTrigger } from '@core/primitives/automations/api';
import {
  changePeriod,
  clampMonthDay,
  DEFAULT_CRON_STATE,
  daysInMonth,
  neverRunsReason,
  PERIOD_ORDER,
  toCron,
} from './cron-utils';
import type { CronState } from './types';

const runs = (expr: string) => {
  try {
    assertValidCronTrigger({ expr, tz: 'UTC' });
    return true;
  } catch {
    return false;
  }
};

describe('yearly schedule days', () => {
  it('offers only the days each month has, and the 29th of February', () => {
    expect(Array.from({ length: 12 }, (_, i) => daysInMonth(i + 1))).toEqual([
      31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31,
    ]);
  });

  it('runs every schedule the picker can emit, whatever day was picked before', () => {
    // The picker emits toCron(clampMonthDay(next)) for every change; `monthDay` may be
    // any day carried over from another month or period.
    const never: string[] = [];
    for (const period of PERIOD_ORDER) {
      for (let month = 1; month <= 12; month++) {
        for (let monthDay = 1; monthDay <= 31; monthDay++) {
          const state: CronState = { ...DEFAULT_CRON_STATE, month, monthDay };
          const expr = toCron(clampMonthDay(changePeriod(state, period)));
          if (!runs(expr)) never.push(expr);
        }
      }
    }
    expect(never).toEqual([]);
  });

  it('moves a day the new month lacks to its last day, and February to the 28th', () => {
    const on31st = { ...DEFAULT_CRON_STATE, period: 'year' as const, monthDay: 31 };
    expect(toCron(clampMonthDay({ ...on31st, month: 4 }))).toBe('0 9 30 4 *');
    expect(toCron(clampMonthDay({ ...on31st, month: 2 }))).toBe('0 9 28 2 *');
    expect(toCron(clampMonthDay({ ...on31st, month: 2, monthDay: 29 }))).toBe('0 9 29 2 *');
    // Every month on the 31st runs in the months that have one.
    expect(toCron(clampMonthDay({ ...on31st, period: 'month' }))).toBe('0 9 31 * *');
  });
});

describe('neverRunsReason', () => {
  it('names the day the month does not have', () => {
    expect(neverRunsReason('0 9 31 4 *')).toBe(
      'April has no 31st, so this schedule never runs. Pick another day to save your changes.'
    );
    expect(neverRunsReason('not a schedule')).toBe(
      'This schedule never runs. Pick another schedule to save your changes.'
    );
  });
});

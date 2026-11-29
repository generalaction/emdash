import { describe, expect, it } from 'vitest';
import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from './measure-growth';

let sink = 0;

const linear = (size: number) => {
  let total = 0;
  for (let index = 0; index < size; index += 1) total += index & 7;
  sink += total;
};

const quadratic = (size: number) => {
  let total = 0;
  for (let outer = 0; outer < size; outer += 1) {
    for (let inner = outer; inner < size; inner += 1) total += inner & 7;
  }
  sink += total;
};

describe('measureGrowth', () => {
  it(
    'reports about the size factor for linear work',
    () => {
      expect(measureGrowth(linear, { size: 50_000 }).ratio).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );

  // Repetitions are calibrated on the small size, so keep them few: each large sample of
  // quadratic work costs factor ** 2 times a small one.
  it(
    'reports about the square of the size factor for quadratic work',
    { timeout: GROWTH_TEST_TIMEOUT_MS },
    () => {
      const growth = measureGrowth(quadratic, { size: 1_000, minSampleMs: 1, samples: 3 });
      expect(growth.ratio, JSON.stringify(growth)).toBeGreaterThan(LINEAR_GROWTH_LIMIT);
      expect(sink).toBeGreaterThan(0);
    }
  );
});

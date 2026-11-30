import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GROWTH_TEST_TIMEOUT_MS,
  LINEAR_GROWTH_LIMIT,
  cpuClockTickMs,
  measureGrowth,
} from './measure-growth';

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

describe('measureGrowth on a coarse CPU clock', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Windows reports process CPU time in ticks of 15.6 ms: a short run reads 0.
  const TICK_US = 15_600;
  const useCoarseClock = () => {
    const real = process.cpuUsage.bind(process);
    vi.spyOn(process, 'cpuUsage').mockImplementation(() => {
      const { user, system } = real();
      return {
        user: Math.floor(user / TICK_US) * TICK_US,
        system: Math.floor(system / TICK_US) * TICK_US,
      };
    });
  };

  it(
    'measures the tick, then samples several ticks long without overshooting',
    { timeout: GROWTH_TEST_TIMEOUT_MS },
    async () => {
      useCoarseClock();
      // The tick is probed once per module instance, so load a fresh one that sees the mock.
      vi.resetModules();
      const fresh = await import('./measure-growth');
      expect(fresh.cpuClockTickMs()).toBeGreaterThan(10);
      const growth = fresh.measureGrowth(linear, {
        size: 50_000,
        factor: 4,
        samples: 3,
        minSampleMs: 1,
      });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(9);
      expect(growth.smallMs).toBeGreaterThan(0);
      // 4 ticks is about 62 ms; calibration by wall time stays within a few times that.
      expect(growth.smallMs).toBeLessThan(500);
    }
  );

  it('reports a positive tick on this platform', () => {
    expect(cpuClockTickMs()).toBeGreaterThan(0);
  });
});

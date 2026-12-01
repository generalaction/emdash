import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Growth, GrowthOptions } from './measure-growth';

/**
 * Every test here runs on a fake clock: a counter of virtual microseconds that only the
 * synthetic workloads advance, so nothing depends on how fast or busy the machine is.
 * `process.cpuUsage()` reads the counter rounded down to a tick, and `performance.now()`
 * reads it exactly, like the real clocks do. Real-time measurements belong to the redaction
 * guard in `logger/redact.test.ts`.
 */
async function installFakeClock(tickUs: number) {
  let wallUs = 0;
  let cpuUs = 0;
  // Reads advance the counter by 1 us only while the tick is probed, which spins until the
  // reading changes and would never end on a counter that only workloads advance.
  let probing = true;
  const clock = {
    /** Share of each workload cost the CPU clock is charged; below 1 simulates preemption. */
    cpuShare: 1,
    advance(us: number) {
      wallUs += us;
      cpuUs += us * clock.cpuShare;
    },
    /** A workload that costs `costUs(size)` per call and records the sizes it was called with. */
    workload(costUs: (size: number) => number) {
      const sizes: number[] = [];
      const run = (size: number) => {
        sizes.push(size);
        clock.advance(costUs(size));
      };
      return { run, sizes };
    },
  };
  vi.spyOn(performance, 'now').mockImplementation(() => wallUs / 1000);
  vi.spyOn(process, 'cpuUsage').mockImplementation(() => {
    if (probing) {
      wallUs += 1;
      cpuUs += 1;
    }
    return { user: Math.floor(cpuUs / tickUs) * tickUs, system: 0 };
  });
  // The tick is probed once per module instance, so load a fresh one that sees the mocks.
  vi.resetModules();
  const growth = await import('./measure-growth');
  const tickMs = growth.cpuClockTickMs();
  probing = false;
  return { ...growth, clock, tickMs };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// 1 us is the CPU clock on Linux and macOS; Windows reports process CPU time in 15.6 ms ticks.
describe.each([
  // Exact up to the 1 us rounding of each reading.
  { name: '1 us', tickUs: 1, low: 0.99, high: 1.01 },
  // A sample spans at least 4 ticks, so a tick of rounding moves it by at most a quarter:
  // the ratio of two samples is off by at most 0.75 / 1.25 = 0.6 below or 1.25 / 0.75 = 1.67 above.
  { name: '15.6 ms', tickUs: 15_600, low: 0.6, high: 1.67 },
])('measureGrowth on a $name CPU clock', ({ tickUs, low, high }) => {
  const measure = async (
    cost: (size: number) => number,
    options: Partial<GrowthOptions> & { size: number }
  ) => {
    const fake = await installFakeClock(tickUs);
    const { run, sizes } = fake.clock.workload(cost);
    return { growth: fake.measureGrowth(run, options), sizes, ...fake };
  };
  // 100 us per call at the small size.
  const linear = (size: number) => size / 10;
  const quadratic = (size: number) => (size * size) / 100;
  const expectRatio = (growth: Growth, expected: number) => {
    expect(growth.ratio, JSON.stringify(growth)).toBeGreaterThan(expected * low);
    expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(expected * high);
  };

  it('probes the tick of the clock', async () => {
    const { tickMs } = await installFakeClock(tickUs);
    expect(tickMs).toBe(tickUs / 1000);
  });

  it.each([4, 8])('measures linear work near the factor %i', async (factor) => {
    const { growth } = await measure(linear, { size: 1_000, factor });
    expectRatio(growth, factor);
  });

  it.each([4, 8])('measures quadratic work near the square of the factor %i', async (factor) => {
    const { growth } = await measure(quadratic, { size: 100, factor });
    expectRatio(growth, factor ** 2);
  });

  // The bound the redaction guards use with a factor of 4: linear reads 4, quadratic 16.
  it('keeps quadratic work above the redaction bound at factor 4', async () => {
    const { growth } = await measure(quadratic, { size: 100, factor: 4, samples: 3 });
    expect(growth.ratio, JSON.stringify(growth)).toBeGreaterThan(9);
  });

  it('times both samples for at least minSampleMs and four ticks', async () => {
    const { growth, tickMs } = await measure(linear, {
      size: 1_000,
      factor: 4,
      samples: 3,
      minSampleMs: 1,
    });
    const minMs = Math.max(1, 4 * tickMs);
    expect(growth.smallMs, JSON.stringify(growth)).toBeGreaterThanOrEqual(minMs);
    expect(growth.largeMs, JSON.stringify(growth)).toBeGreaterThanOrEqual(minMs);
  });

  // A call that is a third of a sample calibrates to a few repetitions, fewer than
  // 2 * factor: the larger input used to round down to a single timed call.
  it('times the larger input as at least two calls, each sample as long as minSampleMs', async () => {
    const factor = 4;
    const samples = 3;
    const sampleMs = Math.max(6, 4 * (tickUs / 1000));
    const { growth, sizes } = await measure((size) => (sampleMs * size * 10) / 3, {
      size: 100,
      factor,
      samples,
      minSampleMs: sampleMs,
    });
    expect(growth.repetitions, JSON.stringify(growth)).toBeLessThan(2 * factor);
    expect(growth.largeRepetitions, JSON.stringify(growth)).toBeGreaterThanOrEqual(2);
    expect(growth.smallMs).toBeGreaterThanOrEqual(sampleMs);
    expect(growth.largeMs).toBeGreaterThanOrEqual(sampleMs);
    // One warm-up call, then every timed sample of the larger input made the same, >= 2, calls.
    expect(sizes.filter((size) => size === 100 * factor)).toHaveLength(
      1 + samples * growth.largeRepetitions
    );
    expectRatio(growth, factor);
  });

  // Simulates a process that was preempted: calibration sees wall time, but the CPU clock
  // is charged for only 30% of it, so the first samples read short.
  it('lengthens samples that read short until they reach minSampleMs', async () => {
    const fake = await installFakeClock(tickUs);
    fake.clock.cpuShare = 0.3;
    const { run } = fake.clock.workload(linear);
    const growth = fake.measureGrowth(run, { size: 1_000, factor: 4, samples: 3 });
    const minMs = Math.max(20, 4 * fake.tickMs);
    const callMs = 0.1;
    expect(growth.smallMs, JSON.stringify(growth)).toBeGreaterThanOrEqual(minMs);
    expect(growth.largeMs, JSON.stringify(growth)).toBeGreaterThanOrEqual(minMs);
    // More calls than the wall time calibration asked for: 1.15 is its headroom.
    expect(growth.repetitions * callMs).toBeGreaterThan(minMs * 1.15 * 2);
    expectRatio(growth, 4);
  });

  // Work that costs the same at both sizes: the larger sample starts at 1/factor of the
  // smaller one and is lengthened on its own, so the ratio is still measured from long samples.
  it('lengthens the larger sample on its own', async () => {
    const { growth } = await measure(() => 100, { size: 1_000, factor: 4, samples: 3 });
    const minMs = Math.max(20, 4 * (tickUs / 1000));
    expect(growth.largeRepetitions, JSON.stringify(growth)).toBeGreaterThan(growth.repetitions / 4);
    expect(growth.largeMs, JSON.stringify(growth)).toBeGreaterThanOrEqual(minMs);
    expectRatio(growth, 1);
  });
});

describe('measureCpuMs', () => {
  it('returns the CPU time of the work, not the wall time', async () => {
    const { measureCpuMs, clock } = await installFakeClock(1);
    clock.cpuShare = 0.5;
    expect(measureCpuMs(() => clock.advance(10_000))).toBeCloseTo(5, 2);
  });
});

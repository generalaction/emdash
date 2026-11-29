/**
 * Upper bound for `measureGrowth(...).ratio` with the default factor of 8. Linear work
 * measures about 8 and quadratic work about 64, so 20 leaves room for a noisy runner on
 * both sides (2.5x above linear, 3.2x below quadratic).
 */
export const LINEAR_GROWTH_LIMIT = 20;

/**
 * Timeout for a growth test. Each one runs for a second or two here; this leaves room for
 * a runner many times slower. It bounds how long a test may run, not what it asserts.
 */
export const GROWTH_TEST_TIMEOUT_MS = 60_000;

export type GrowthOptions = {
  /** The smaller input size. The larger is `size * factor`. */
  size: number;
  /** How much larger the second input is. Defaults to 8. */
  factor?: number;
  /** Timed samples per size; the fastest is kept. Defaults to 5. */
  samples?: number;
  /** Repeat the call until one sample of the small size takes at least this long. */
  minSampleMs?: number;
};

export type Growth = {
  /** Fastest time for the larger input divided by the fastest for the smaller one. */
  ratio: number;
  smallMs: number;
  largeMs: number;
  repetitions: number;
};

/**
 * Measures how running time grows with input size, for complexity tests that must not
 * depend on how fast the machine is. Times `run(size)` and `run(size * factor)` with the
 * same number of repetitions, alternating between them, keeps the fastest of several
 * samples of each, and returns their ratio: about `factor` for linear work and about
 * `factor ** 2` for quadratic work. Times are CPU times (see {@link measureCpuMs}) and are
 * never compared to a fixed bound, so a slow or busy runner shifts both measurements
 * together.
 */
export function measureGrowth(run: (size: number) => unknown, options: GrowthOptions): Growth {
  const factor = options.factor ?? 8;
  const samples = options.samples ?? 5;
  const minSampleMs = options.minSampleMs ?? 20;
  const large = options.size * factor;
  const timeRuns = (size: number, repetitions: number) =>
    measureCpuMs(() => {
      for (let index = 0; index < repetitions; index += 1) run(size);
    });

  // Warm up the JIT and any lazily built state for both sizes before calibrating, so the
  // repetition count reflects optimised code.
  for (let warmUp = 0; warmUp < 3; warmUp += 1) run(options.size);
  run(large);

  let repetitions = 1;
  for (;;) {
    // Alternate the two sizes so that load from other processes, which comes and goes,
    // affects both measurements alike instead of only the later one.
    let smallMs = Number.POSITIVE_INFINITY;
    let largeMs = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < samples; sample += 1) {
      smallMs = Math.min(smallMs, timeRuns(options.size, repetitions));
      largeMs = Math.min(largeMs, timeRuns(large, repetitions));
    }
    // Samples shorter than this are dominated by timer resolution and fixed costs. Keep
    // adding repetitions, however many attempts that takes, until they are long enough.
    if (smallMs >= minSampleMs / 2 || repetitions >= MAX_REPETITIONS) {
      return { ratio: largeMs / smallMs, smallMs, largeMs, repetitions };
    }
    const scale = smallMs > 0 ? Math.ceil(minSampleMs / smallMs) : 16;
    repetitions = Math.min(MAX_REPETITIONS, repetitions * Math.min(Math.max(scale, 2), 16));
  }
}

const MAX_REPETITIONS = 1 << 16;

/**
 * Runs `work` and returns the CPU time it used in milliseconds. CPU time, not wall time:
 * a run that is preempted or waits for a busy core is not charged for the wait, so a short
 * run that fits in one time slice and a long one split across many are timed alike. This
 * is the process's CPU time: vitest runs each test file in its own process here, and on
 * Linux `process.threadCpuUsage()` is far coarser (the same run read 1.8 to 6.0 ms on a busy
 * core, where `process.cpuUsage()` read 4.4 ms every time). Falls back to wall time
 * outside Node.
 */
export function measureCpuMs(work: () => unknown): number {
  const node = (globalThis as { process?: { cpuUsage?: () => CpuUsage } }).process;
  if (!node?.cpuUsage) {
    const start = performance.now();
    work();
    return performance.now() - start;
  }
  const start = node.cpuUsage();
  work();
  const end = node.cpuUsage();
  return (end.user - start.user + end.system - start.system) / 1000;
}

type CpuUsage = { user: number; system: number };

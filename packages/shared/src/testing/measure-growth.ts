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
 * `factor ** 2` for quadratic work. Absolute times are never compared to a fixed bound,
 * so a slow or busy runner shifts both measurements together.
 */
export function measureGrowth(run: (size: number) => unknown, options: GrowthOptions): Growth {
  const factor = options.factor ?? 8;
  const samples = options.samples ?? 5;
  const minSampleMs = options.minSampleMs ?? 20;
  const large = options.size * factor;

  // Warm up the JIT and any lazily built state for both sizes before calibrating, so the
  // repetition count reflects optimised code.
  for (let warmUp = 0; warmUp < 3; warmUp += 1) run(options.size);
  run(large);
  let repetitions = 1;
  while (repetitions < 1 << 16 && time(run, options.size, repetitions) < minSampleMs) {
    repetitions *= 2;
  }

  for (let attempt = 0; ; attempt += 1) {
    // Alternate the two sizes so that load from other processes, which comes and goes,
    // affects both measurements alike instead of only the later one.
    let smallMs = Number.POSITIVE_INFINITY;
    let largeMs = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < samples; sample += 1) {
      smallMs = Math.min(smallMs, time(run, options.size, repetitions));
      largeMs = Math.min(largeMs, time(run, large, repetitions));
    }
    // Code that sped up after calibration gives samples too short to time reliably.
    if (smallMs >= minSampleMs / 2 || attempt === 2 || repetitions >= 1 << 16) {
      return { ratio: largeMs / smallMs, smallMs, largeMs, repetitions };
    }
    repetitions *= 2;
  }
}

function time(run: (size: number) => unknown, size: number, repetitions: number): number {
  const start = performance.now();
  for (let index = 0; index < repetitions; index += 1) run(size);
  return performance.now() - start;
}

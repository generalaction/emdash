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
  /**
   * Repeat the call until one sample of each size takes at least this long. Raised to four
   * ticks of the CPU clock when the clock is coarser than that.
   */
  minSampleMs?: number;
};

export type Growth = {
  /** Fastest time for the larger input divided by the fastest for the smaller one. */
  ratio: number;
  smallMs: number;
  largeMs: number;
  /** How many times the call was repeated per sample of the smaller size. */
  repetitions: number;
  /** How many times the call was repeated per sample of the larger size. */
  largeRepetitions: number;
};

/**
 * Measures how running time grows with input size, for complexity tests that must not
 * depend on how fast the machine is. Times `run(size)` and `run(size * factor)`, alternating
 * between them, keeps the fastest of several samples of each, and returns their ratio of
 * time per call: about `factor` for linear work and about `factor ** 2` for quadratic work.
 * Times are CPU times (see {@link measureCpuMs}) and are never compared to a fixed bound, so
 * a slow or busy runner shifts both measurements together.
 *
 * Both samples repeat the call until they last `minSampleMs`, or four ticks of the CPU clock
 * if that is longer (see {@link cpuClockTickMs}): the CPU clock reads in whole ticks, so a
 * sample must span several of them for one tick to be a small error. The larger input starts
 * at `factor` times fewer calls, so both samples take about as long, but never fewer than two
 * calls, and it is lengthened on its own if its sample is too short: one slow call must not
 * decide the ratio.
 */
export function measureGrowth(run: (size: number) => unknown, options: GrowthOptions): Growth {
  const factor = options.factor ?? 8;
  const samples = options.samples ?? 5;
  const minSampleMs = Math.max(options.minSampleMs ?? 20, TICKS_PER_SAMPLE * cpuClockTickMs());
  // Aim above the minimum, so a sample that reads a little low still passes it.
  const targetMs = minSampleMs * HEADROOM;
  const large = options.size * factor;
  const timeRuns = (size: number, repetitions: number) =>
    measureCpuMs(() => {
      for (let index = 0; index < repetitions; index += 1) run(size);
    });

  // Warm up the JIT and any lazily built state for both sizes before calibrating, so the
  // repetition count reflects optimised code.
  for (let warmUp = 0; warmUp < 3; warmUp += 1) run(options.size);
  run(large);

  // Calibrate with wall time: unlike the CPU clock it has no coarse tick, so a sample that
  // reads 0 ms there cannot make the count overshoot.
  let repetitions = 1;
  for (;;) {
    const start = performance.now();
    for (let index = 0; index < repetitions; index += 1) run(options.size);
    const wallMs = performance.now() - start;
    if (wallMs >= targetMs || repetitions >= MAX_REPETITIONS) break;
    repetitions = scaleRepetitions(repetitions, targetMs, wallMs);
  }
  let largeRepetitions = Math.max(MIN_LARGE_REPETITIONS, Math.ceil(repetitions / factor));

  for (;;) {
    // Alternate the two sizes so that load from other processes, which comes and goes,
    // affects both measurements alike instead of only the later one.
    let smallMs = Number.POSITIVE_INFINITY;
    let largeMs = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < samples; sample += 1) {
      smallMs = Math.min(smallMs, timeRuns(options.size, repetitions));
      largeMs = Math.min(largeMs, timeRuns(large, largeRepetitions));
    }
    // CPU time can fall far short of wall time when the process was preempted throughout
    // calibration, and the larger input can cost less than `factor` times the smaller one.
    // Add repetitions to whichever sample is too short. The CPU clock reads in whole ticks,
    // so a sample under four of them can be off by a quarter or more.
    const smallLong = smallMs >= minSampleMs || repetitions >= MAX_REPETITIONS;
    const largeLong = largeMs >= minSampleMs || largeRepetitions >= MAX_REPETITIONS;
    if (smallLong && largeLong) {
      const ratio = largeMs / largeRepetitions / (smallMs / repetitions);
      return { ratio, smallMs, largeMs, repetitions, largeRepetitions };
    }
    if (!smallLong) repetitions = scaleRepetitions(repetitions, targetMs, smallMs);
    if (!largeLong) largeRepetitions = scaleRepetitions(largeRepetitions, targetMs, largeMs);
  }
}

// Enough for a call of a fraction of a microsecond to fill a sample of several ticks.
const MAX_REPETITIONS = 1 << 24;
/** CPU clock ticks a sample must span, so that one tick of rounding is at most a quarter. */
const TICKS_PER_SAMPLE = 4;
/** Calls in a sample of the larger input, at least: one slow call must not decide it. */
const MIN_LARGE_REPETITIONS = 2;
/** How far above the minimum sample length to aim. */
const HEADROOM = 1.15;

/** `count` scaled to reach `targetMs`, by 1.25 to 16 times, so a count reached from 0 ms is bounded. */
function scaleRepetitions(count: number, targetMs: number, measuredMs: number): number {
  const scale = measuredMs > 0 ? Math.min(Math.max(targetMs / measuredMs, 1.25), 16) : 16;
  return Math.min(MAX_REPETITIONS, Math.ceil(count * scale));
}

let cpuTickMs: number | undefined;

/**
 * The tick of the process CPU clock in milliseconds: how far `process.cpuUsage()` moves at
 * least between two different readings. About 1 microsecond on Linux and macOS, 15.6 ms on
 * Windows. Probed once per process by spinning until the reading changes. Zero outside Node,
 * where {@link measureCpuMs} uses wall time.
 */
export function cpuClockTickMs(): number {
  if (cpuTickMs !== undefined) return cpuTickMs;
  const node = (globalThis as { process?: { cpuUsage?: () => CpuUsage } }).process;
  if (!node?.cpuUsage) return (cpuTickMs = 0);
  const total = () => {
    const { user, system } = node.cpuUsage!();
    return user + system;
  };
  let tick = Number.POSITIVE_INFINITY;
  let last = total();
  for (let changes = 0; changes < 4; changes += 1) {
    let now = total();
    while (now === last) now = total();
    // The first change may come from a partly elapsed tick; keep the smallest.
    tick = Math.min(tick, now - last);
    last = now;
  }
  return (cpuTickMs = tick / 1000);
}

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

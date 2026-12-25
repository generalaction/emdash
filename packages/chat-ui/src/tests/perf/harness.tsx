/**
 * perf/harness — shared helpers for the chat-ui performance test suite.
 *
 *   now()    — performance.now() alias.
 *   record() — structured console.table log for diffing across runs.
 */

// ── Timing helpers ────────────────────────────────────────────────────────────

/** High-resolution timestamp in milliseconds. */
export const now = (): number => performance.now();

// ── Logging ───────────────────────────────────────────────────────────────────

export type PerfRecord = {
  label: string;
  [key: string]: string | number | undefined;
};

/**
 * Log a structured perf record to the console.
 * Outputs as console.table for easy comparison between runs.
 */
export function record(metrics: PerfRecord | PerfRecord[]): void {
  const rows = Array.isArray(metrics) ? metrics : [metrics];
  // eslint-disable-next-line no-console
  console.table(rows);
}

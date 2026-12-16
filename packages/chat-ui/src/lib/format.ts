/**
 * Formatting utilities — pure functions for human-readable strings.
 */

/** Convert a duration in milliseconds to a whole-seconds string, e.g. 3200 → "3". */
export function formatDurationSeconds(ms: number): string {
  return String(Math.floor(ms / 1000));
}

/** Format a measured turn using a short seconds or hours/minutes/seconds label. */
export function formatTurnDuration(ms: number): string {
  if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 10_000) return `${Math.round(ms / 100) / 10}s`;
  const totalSeconds = Math.round(ms / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const units: string[] = [];
  if (hours > 0) units.push(`${hours}h`);
  if (minutes > 0) units.push(`${minutes}m`);
  if (minutes > 0 || seconds > 0) units.push(`${seconds}s`);
  return units.join(' ');
}

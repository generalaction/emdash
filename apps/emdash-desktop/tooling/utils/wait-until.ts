export const WAIT_DEADLINE_MS = 10_000;

// Checks once per frame until `check()` holds or the deadline passes. The
// deadline bounds each wait so a regression reports its condition and last value.

export function waitUntil(
  what: string,
  check: () => boolean,
  lastSeen: () => unknown,
  deadlineMs = WAIT_DEADLINE_MS
): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + deadlineMs;
    const poll = () => {
      if (check()) resolve();
      else if (performance.now() >= deadline) {
        reject(
          new Error(
            `Timed out after ${deadlineMs} ms waiting for ${what}; last saw ${JSON.stringify(lastSeen())}`
          )
        );
      } else requestAnimationFrame(poll);
    };
    poll();
  });
}

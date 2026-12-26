import { systemClock } from '../scheduling';

const TIMEOUT_MS = 1000;
const INTERVAL_MS = 1;

export async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const startedAt = systemClock.now();

  while (systemClock.now() - startedAt <= TIMEOUT_MS) {
    if (await predicate()) return;
    await systemClock.sleep(INTERVAL_MS);
  }

  throw new Error(`Timed out waiting for condition after ${TIMEOUT_MS}ms`);
}

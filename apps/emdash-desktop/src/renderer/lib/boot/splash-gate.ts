/**
 * The boot splash gate: decides when the single boot loading state ends.
 *
 * The splash lifts when the last-active view can render — mementos and
 * navigation restored, the session/onboarding queries answered, and the one
 * Project that view needs hydrated from desktop state — raced against a short
 * timer that starts once the backend answers. Host readiness and attachment
 * continue independently behind the gate.
 */

export type SplashGateOutcome = 'ready' | 'timeout';

export const SPLASH_GATE_TIMEOUT_MS = 3000;

/**
 * Races the gate conditions against the splash deadline. A rejected condition
 * counts as settled: an errored dependency must surface its product error
 * state behind a lifted splash, never hold the splash forever.
 *
 * The deadline starts when the first condition settles, not at boot. Every
 * condition is a wire read that queues until the backend registers its
 * controllers, so until one settles the backend is still starting: the splash
 * stays up, a failed backend replaces the window with recovery, and a hung one
 * trips the boot watchdog's escape hatch on the splash.
 */
export function raceSplashGate(
  conditions: readonly Promise<unknown>[],
  timeoutMs: number
): Promise<SplashGateOutcome> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const firstSettled = Promise.race(conditions.map((c) => c.then(noop, noop)));
    void firstSettled.then(() => {
      if (!settled) timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    void Promise.allSettled(conditions).then(() => {
      settled = true;
      clearTimeout(timer);
      resolve('ready');
    });
  });
}

function noop(): void {}

export async function waitForActiveProjectContext(options: {
  navigationRestored: Promise<unknown>;
  projectsLoaded: Promise<unknown>;
  activeProjectId: () => string | undefined;
  hydrateProjectContext: (projectId: string) => Promise<unknown>;
}): Promise<void> {
  await options.navigationRestored;
  const projectId = options.activeProjectId();
  if (!projectId) return;
  await options.projectsLoaded;
  await options.hydrateProjectContext(projectId);
}

let resolveAppQueries: (() => void) | undefined;
const appQueries = new Promise<void>((resolve) => {
  resolveAppQueries = resolve;
});

/** AppContent reports that the session/onboarding queries have resolved. */
export function reportAppQueriesSettled(): void {
  resolveAppQueries?.();
}

/** Gate condition: the session/onboarding queries have resolved. */
export function appQueriesSettled(): Promise<void> {
  return appQueries;
}

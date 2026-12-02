/**
 * The boot splash gate: decides when the single boot loading state ends.
 *
 * The splash lifts when the last-active view can render — mementos and
 * navigation restored, the session/onboarding queries answered, and the one
 * Project that view needs hydrated from desktop state — or, once the backend
 * has answered, a short while after the last condition settled. Host
 * readiness and attachment continue independently behind the gate.
 */

export type SplashGateOutcome = 'ready' | 'timeout';

export const SPLASH_GATE_TIMEOUT_MS = 3000;

/**
 * Races the gate conditions against the splash deadline. A rejected condition
 * counts as settled: an errored dependency must surface its product error
 * state behind a lifted splash, never hold the splash forever.
 *
 * Nothing lifts the splash before `backendAnswered` (the first frame from the
 * backend). A condition can settle earlier without the backend, for example by
 * a client-side wire timeout, so until the backend answers the splash stays up:
 * a failed backend replaces the window with recovery, and a hung one trips the
 * boot watchdog's escape hatch on it. After the answer, the deadline runs from
 * the last condition that settled, and only once one has: an answer alone
 * starts no clock, so a slow renderer keeps the splash until it progresses.
 */
export function raceSplashGate(
  conditions: readonly Promise<unknown>[],
  timeoutMs: number,
  backendAnswered: Promise<unknown>
): Promise<SplashGateOutcome> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let answered = false;
    let anySettled = false;
    let settled = false;
    const restartDeadline = () => {
      if (!answered || !anySettled || settled) return;
      clearTimeout(timer);
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    };
    void backendAnswered.then(() => {
      answered = true;
      restartDeadline();
    });
    const conditionSettled = () => {
      anySettled = true;
      restartDeadline();
    };
    for (const condition of conditions) void condition.then(conditionSettled, conditionSettled);
    void Promise.all([backendAnswered, Promise.allSettled(conditions)]).then(() => {
      settled = true;
      clearTimeout(timer);
      resolve('ready');
    });
  });
}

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

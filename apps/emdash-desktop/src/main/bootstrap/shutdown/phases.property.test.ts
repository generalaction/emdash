/**
 * Property: quit cleanup runs every critical step exactly once, in dependency order, and
 * closes the app database last among the steps that may still write to it — whatever
 * subset of steps throws, finishes asynchronously or never finishes — and quits within its
 * deadlines.
 *
 * Law, for every assignment of outcomes {ok-sync, ok-async, throws, rejects, hangs} to the
 * critical steps and the best-effort project dispose:
 *  - each critical step up to the hanging one runs exactly once (all of them, and
 *    `closeAppDb`, when none hangs); a later step runs at most once;
 *  - `projects.release` < `runtimes.dispose` < `appScope.dispose` < `telemetry.dispose`
 *    < `closeAppDb` (call order), i.e. nothing that can still write through the database
 *    (telemetry persists its session state through it) runs after it is closed;
 *  - `runQuitCleanup` has settled once time has advanced by the 5 s critical deadline + the
 *    0.4 s grace window, checked right after advancing time.
 *
 * Guards:
 *  - 278a732cd8 (#3571) telemetry was disposed after the app database was closed, so the
 *    telemetry session end could not be persisted on quit;
 *  - pr2655 (ee29fa2fff, 5e3f29b8f7, 03f04fd4dc) one failing step skipped the rest, runtimes
 *    were disposed before projects released their leases, and runtime cleanup was not
 *    awaited before quitting;
 *  - 2eaa3ef6dc (#1862), its quit half: quit did not await `telemetryService.dispose()`
 *    (here: an asynchronous step finishes before the next ordered step starts).
 */
import fc from 'fast-check';
import { describe, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ order: [] as string[], outcome: new Map<string, string>() }));

function step(name: string): () => unknown {
  return () => {
    calls.order.push(name);
    switch (calls.outcome.get(name)) {
      case 'throws':
        throw new Error(`${name} failed`);
      case 'rejects':
        return Promise.reject(new Error(`${name} rejected`));
      case 'ok-async':
        // Completes a few turns later, so a caller that does not await it moves on first.
        return new Promise<void>((resolve) =>
          setTimeout(() => {
            calls.order.push(`${name}:done`);
            resolve();
          }, 10)
        );
      case 'hangs':
        return new Promise<void>(() => {});
      default:
        return undefined;
    }
  };
}

vi.mock('@main/core/acp/agent-status-bridge', () => ({
  acpAgentStatusBridge: { dispose: step('acp-bridge') },
}));
vi.mock('@main/core/agent-status/agent-status-service', () => ({
  agentStatusService: { dispose: step('agent-status') },
}));
vi.mock('@main/core/agent-status/tui-agent-status-bridge', () => ({
  tuiAgentStatusBridge: { dispose: step('tui-bridge') },
}));
vi.mock('@main/db/instance', () => ({ closeAppDb: step('database') }));
vi.mock('@main/host/updates/update-service', () => ({ updateService: { dispose: vi.fn() } }));
vi.mock('@main/lib/logger', () => ({
  log: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('@main/lib/telemetry', () => ({
  telemetryService: { capture: vi.fn(), dispose: step('telemetry') },
}));
vi.mock('../core/app-scope', () => ({ appScope: { dispose: step('app-scope') } }));
vi.mock('../core/service-instances', () => ({ disposeNotificationService: vi.fn() }));

const { configureQuitCleanupServices, runQuitCleanup } = await import('./phases');

const CRITICAL = [
  'acp-bridge',
  'tui-bridge',
  'agent-status',
  'projects-release',
  'runtimes',
  'app-scope',
  'telemetry',
  'database',
  'editor-buffers',
] as const;
const ORDERED = ['projects-release', 'runtimes', 'app-scope', 'telemetry', 'database'];
const outcome = fc.constantFrom('ok-sync', 'ok-async', 'throws', 'rejects');
// Index of the critical step that never finishes, or -1 (most runs) when every step finishes.
const hangAt = fc.oneof(
  { arbitrary: fc.constant(-1), weight: 2 },
  { arbitrary: fc.integer({ min: 0, max: CRITICAL.length - 1 }), weight: 1 }
);

describe('runQuitCleanup (property)', () => {
  it('runs each critical step once and closes the database after everything that writes', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          critical: fc.tuple(...CRITICAL.map(() => outcome)),
          hang: hangAt,
          projectsDispose: fc.oneof(outcome, fc.constant('hangs')),
        }),
        async ({ critical, hang, projectsDispose }) => {
          // Fake timers live only inside one run (see coordinator.property.test.ts).
          vi.useFakeTimers();
          try {
            calls.order.length = 0;
            calls.outcome.clear();
            CRITICAL.forEach((name, i) =>
              calls.outcome.set(name, i === hang ? 'hangs' : critical[i]!)
            );
            calls.outcome.set('projects-dispose', projectsDispose);
            configureQuitCleanupServices({
              automations: { stop: vi.fn() },
              editorBuffers: {
                dispose: step('editor-buffers') as () => void,
                retryFailedClears: () => true,
              },
              projects: {
                release: step('projects-release') as () => Promise<void>,
                dispose: step('projects-dispose') as () => Promise<void>,
              },
              pullRequests: { dispose: vi.fn() },
              runtimes: { dispose: step('runtimes') as () => Promise<void> },
            });

            let settled = false;
            const done = runQuitCleanup().then(() => (settled = true));
            await vi.advanceTimersByTimeAsync(5_400);
            if (!settled) throw new Error('cleanup did not settle within the deadlines');
            await done;

            CRITICAL.forEach((name, i) => {
              const count = calls.order.filter((c) => c === name).length;
              const required = hang === -1 || i <= hang;
              if (required ? count !== 1 : count > 1) {
                throw new Error(`${name} ran ${count} times: ${calls.order}`);
              }
            });
            const positions = ORDERED.map((name) => calls.order.indexOf(name));
            for (let i = 1; i < positions.length; i += 1) {
              if (positions[i] === -1) continue;
              if (positions[i - 1] === -1) {
                throw new Error(`${ORDERED[i]} ran without ${ORDERED[i - 1]}: ${calls.order}`);
              }
              // An asynchronous step must also have finished before the next one starts.
              const done = calls.order.indexOf(`${ORDERED[i - 1]}:done`);
              if (done !== -1 && done > positions[i]!) {
                throw new Error(
                  `${ORDERED[i]} started before ${ORDERED[i - 1]} finished: ${calls.order}`
                );
              }
              if (positions[i - 1]! > positions[i]!) {
                throw new Error(`${ORDERED[i - 1]} ran after ${ORDERED[i]}: ${calls.order}`);
              }
            }
          } finally {
            vi.clearAllTimers();
            vi.useRealTimers();
          }
        }
      )
    );
  });
});

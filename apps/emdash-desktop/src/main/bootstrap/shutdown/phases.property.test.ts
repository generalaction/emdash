/**
 * Property: quit cleanup runs every critical step exactly once, in dependency order, and
 * closes the app database last among the steps that may still write to it — whatever
 * subset of steps throws or finishes asynchronously.
 *
 * Law, for every assignment of outcomes {ok-sync, ok-async, throws, rejects} to the
 * critical steps and the best-effort project dispose:
 *  - each critical step runs exactly once, `closeAppDb` exactly once;
 *  - `projects.release` < `runtimes.dispose` < `appScope.dispose` < `telemetry.dispose`
 *    < `closeAppDb` (call order), i.e. nothing that can still write through the database
 *    (telemetry persists its session state through it) runs after it is closed;
 *  - `runQuitCleanup` settles without advancing time past the 5 s critical deadline + 0.4 s
 *    grace window.
 *
 * Guards:
 *  - 278a732cd8 (#3571) telemetry was disposed after the app database was closed, so the
 *    telemetry session end could not be persisted on quit;
 *  - pr2655 (ee29fa2fff, 5e3f29b8f7, 03f04fd4dc) one failing step skipped the rest, runtimes
 *    were disposed before projects released their leases, and runtime cleanup was not
 *    awaited before quitting;
 *  - 2eaa3ef6dc (#1862), the quit half only: quit did not await `telemetryService.dispose()`
 *    (here: an asynchronous step finishes before the next ordered step starts). The other half
 *    of that fix, `dispose()` awaiting its own `kv.del` calls in `telemetry.ts`, is not seen
 *    here: `telemetryService.dispose` is mocked.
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

describe('runQuitCleanup (property)', () => {
  it('runs each critical step once and closes the database after everything that writes', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          critical: fc.tuple(...CRITICAL.map(() => outcome)),
          projectsDispose: outcome,
        }),
        async ({ critical, projectsDispose }) => {
          // Fake timers live only inside one run (see coordinator.property.test.ts).
          vi.useFakeTimers();
          try {
            calls.order.length = 0;
            calls.outcome.clear();
            CRITICAL.forEach((name, i) => calls.outcome.set(name, critical[i]!));
            calls.outcome.set('projects-dispose', projectsDispose);
            configureQuitCleanupServices({
              automations: { stop: vi.fn() },
              editorBuffers: { dispose: step('editor-buffers') as () => void },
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
            await done;
            if (!settled) throw new Error('cleanup did not settle within the deadlines');

            for (const name of CRITICAL) {
              const count = calls.order.filter((c) => c === name).length;
              if (count !== 1) throw new Error(`${name} ran ${count} times: ${calls.order}`);
            }
            const positions = ORDERED.map((name) => calls.order.indexOf(name));
            for (let i = 1; i < positions.length; i += 1) {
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

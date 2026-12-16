/**
 * Property test: GitHub CLI accounts are imported at every boot.
 *
 * Law: for every outcome of the boot's GitHub steps (legacy token import done, asking to retry,
 * or failing; CLI import succeeding or failing), the background phase imports the GitHub CLI
 * accounts exactly once, after the legacy import, announces the account change once, and
 * never lets a failure escape.
 *
 * Guards:
 * - 447f29b55a / ea0710d873 fix: detect GitHub CLI auth via CLI token (#55, #74).
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

const events = vi.hoisted(() => ({ emit: vi.fn() }));
const background = vi.hoisted(() => ({ tasks: [] as Array<Promise<unknown>> }));

vi.mock('electron', () => ({ systemPreferences: { getMediaAccessStatus: () => 'granted' } }));
vi.mock('@core/features/integrations/node/event-host', () => ({ integrationsEvents: events }));
vi.mock('@main/lib/logger', () => ({
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../core/background', () => ({
  runInBackground: (_name: string, task: () => unknown) => {
    background.tasks.push(Promise.resolve().then(task));
  },
}));
vi.mock('./dev-perf', () => ({ startMainDevPerfInstruments: vi.fn() }));
vi.mock('./perf-vitals', () => ({ startPerfVitalsTelemetry: vi.fn() }));
vi.mock('./updater', () => ({ initializeUpdater: vi.fn() }));

const { bootBackground } = await import('./background');

describe('bootBackground GitHub accounts', () => {
  it('imports GitHub CLI accounts once whatever the other steps do', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('done', 'retry', 'throws'),
        fc.boolean(),
        async (legacy, cliFails) => {
          background.tasks = [];
          events.emit.mockClear();
          const order: string[] = [];
          const services = {
            mcpServer: {
              start: vi.fn(async () => undefined),
              refreshRegistration: vi.fn(async () => undefined),
            },
            github: {
              legacyTokenImport: {
                run: vi.fn(async () => {
                  order.push('legacy');
                  if (legacy === 'throws') throw new Error('legacy');
                  return legacy;
                }),
              },
              cliImport: {
                importAccounts: vi.fn(async () => {
                  order.push('cli');
                  if (cliFails) throw new Error('gh');
                }),
              },
            },
          };
          const runtimes = {
            clients: { hostDependencies: { snapshot: { mutate: vi.fn(async () => undefined) } } },
          };
          bootBackground(services as never, runtimes as never);
          const settled = await Promise.allSettled(background.tasks);
          expect(settled.every((s) => s.status === 'fulfilled')).toBe(true);
          expect(services.github.cliImport.importAccounts).toHaveBeenCalledTimes(1);
          expect(order).toEqual(['legacy', 'cli']);
          expect(events.emit).toHaveBeenCalledTimes(1);
        }
      )
    );
  });
});

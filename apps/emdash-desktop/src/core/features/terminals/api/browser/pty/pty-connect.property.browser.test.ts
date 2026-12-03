/**
 * Property (browser project): only the current connection writes to a terminal.
 *
 * For every sequence of connect attempts on a FrontendPty, each of which succeeds or fails, and
 * every interleaving of writes through any attempt's output sink (including late writes after
 * the attempt failed or was superseded):
 *   a write reaches xterm only if its attempt is the latest one and that attempt succeeded.
 *
 * Guards:
 *   2d4b68cc8d  (#3527) a failed connect left its generation current, so its sink kept writing
 *               into the terminal (hand mutation: no generation bump on failure)
 *
 * Browser projects do not load the fast-check setup file, so runs and seed are fast-check's
 * defaults (100 runs, random seed); the printed seed replays a failure.
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { FrontendPty, type FrontendPtyConnector } from './pty';

type Sink = Parameters<FrontendPtyConnector['connect']>[0];
type Step = { kind: 'connect'; ok: boolean } | { kind: 'write'; attempt: number };

describe('FrontendPty connect (property)', () => {
  it('lets only the latest successful connection write to xterm', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.boolean().map((ok) => ({ kind: 'connect' as const, ok })),
            fc.nat({ max: 5 }).map((attempt) => ({ kind: 'write' as const, attempt }))
          ),
          { minLength: 1, maxLength: 12 }
        ),
        async (steps: Step[]) => {
          const sinks: Sink[] = [];
          let outcome = true;
          const connector: FrontendPtyConnector = {
            async connect(sink) {
              sinks.push(sink);
              if (!outcome) throw new Error('attach failed');
              return () => {};
            },
          };
          const pty = new FrontendPty('session-1', undefined, undefined, undefined, connector);
          const written: string[] = [];
          vi.spyOn(pty.terminal, 'write').mockImplementation((data: string | Uint8Array) => {
            written.push(String(data));
          });
          let current = -1;
          let currentOk = false;
          try {
            for (const [i, step] of steps.entries()) {
              if (step.kind === 'connect') {
                outcome = step.ok;
                await pty.connect().catch(() => {});
                current = sinks.length - 1;
                currentOk = step.ok;
                continue;
              }
              if (sinks.length === 0) continue;
              const attempt = step.attempt % sinks.length;
              const before = written.length;
              sinks[attempt]!.write(`w${i}`);
              const reached = written.length > before;
              expect(reached, `write through attempt ${attempt} (current ${current})`).toBe(
                attempt === current && currentOk
              );
            }
          } finally {
            pty.dispose();
          }
        }
      )
    );
  });
});

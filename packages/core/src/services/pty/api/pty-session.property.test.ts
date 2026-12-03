/**
 * Property: a PtySession is silent after it is disposed, and nothing reaches its process after the
 * process exited or the session was disposed.
 *
 * For every sequence of operations from {process output, process exit, write, resize, kill,
 * dispose}, with a process that does or does not exit when killed (real PTYs do), tmux or not:
 *   - no `onData`, `onExit` or `onStateChange` callback runs after `dispose()`;
 *   - `onExit` runs at most once, and only for an exit that happened before `dispose()`;
 *   - no write or resize reaches the process after it exited or the session was disposed;
 *   - the output log holds exactly the output the process produced before `dispose()`
 *     (non-tmux sessions; tmux sessions filter terminal queries).
 *
 * Guards:
 *   931ed47107  exit events after disposal reached the session (dispose killed first, and a
 *               process that exits on kill reported its exit to a disposed session)
 *   (untested guard found by invariants/3 P-1) `write` after the process exited: dropping
 *               `|| this.exited` from the guard fails with `[kill, write]`
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FakePtyProcess } from '#services/pty/testing';
import { PtySession } from './pty-session';

type Op =
  | { kind: 'data'; text: string }
  | { kind: 'exit'; code: number }
  | { kind: 'write'; text: string }
  | { kind: 'resize'; cols: number; rows: number }
  | { kind: 'kill' }
  | { kind: 'dispose' };

const text = fc.stringMatching(/^[a-z ]{1,6}$/);
const op: fc.Arbitrary<Op> = fc.oneof(
  text.map((t) => ({ kind: 'data' as const, text: t })),
  fc.integer({ min: 0, max: 2 }).map((code) => ({ kind: 'exit' as const, code })),
  text.map((t) => ({ kind: 'write' as const, text: t })),
  fc
    .tuple(fc.integer({ min: 1, max: 300 }), fc.integer({ min: 1, max: 100 }))
    .map(([cols, rows]) => ({ kind: 'resize' as const, cols, rows })),
  fc.constant({ kind: 'kill' as const }),
  fc.constant({ kind: 'dispose' as const })
);

describe('PtySession (property)', () => {
  it('is silent after dispose and never touches an exited or disposed process', () => {
    fc.assert(
      fc.property(
        fc.array(op, { maxLength: 25 }),
        fc.boolean(),
        fc.boolean(),
        (ops, exitOnKill, tmux) => {
          const proc = new FakePtyProcess(1, { exitOnKill });
          const events: string[] = [];
          let disposed = false;
          let exitedAt: 'before-dispose' | 'after-dispose' | null = null;
          let produced = '';
          const session = new PtySession(
            'k',
            {
              invocation: { kind: 'argv', executable: 'sh', argv: [] },
              cwd: '/',
              env: {},
              cols: 80,
              rows: 24,
            },
            proc,
            {
              tmux,
              onData: () => events.push(disposed ? 'data-after-dispose' : 'data'),
              onExit: () => events.push(disposed ? 'exit-after-dispose' : 'exit'),
              onStateChange: () => events.push(disposed ? 'state-after-dispose' : 'state'),
            }
          );
          const trackExit = () => {
            if (proc.isExited && exitedAt === null)
              exitedAt = disposed ? 'after-dispose' : 'before-dispose';
          };
          let touchesAfterEnd = 0;
          for (const o of ops) {
            const ended = disposed || proc.isExited;
            const writesBefore = proc.writes.length + proc.resizes.length;
            switch (o.kind) {
              case 'data':
                if (!proc.isExited) {
                  if (!disposed) produced += o.text;
                  proc.emitData(o.text);
                }
                break;
              case 'exit':
                proc.emitExit({ exitCode: o.code, signal: null });
                break;
              case 'write':
                session.write(o.text);
                break;
              case 'resize':
                session.resize(o.cols, o.rows);
                break;
              case 'kill':
                session.kill();
                break;
              case 'dispose':
                // The flag flips before the call: a process exiting synchronously on kill is
                // reporting an exit the session asked for while being disposed.
                disposed = true;
                session.dispose();
                break;
            }
            trackExit();
            if (ended && proc.writes.length + proc.resizes.length > writesBefore)
              touchesAfterEnd += 1;
          }
          expect(events.filter((e) => e.endsWith('after-dispose'))).toEqual([]);
          expect(events.filter((e) => e === 'exit').length).toBeLessThanOrEqual(1);
          if (exitedAt !== 'before-dispose') expect(events).not.toContain('exit');
          expect(touchesAfterEnd).toBe(0);
          if (!tmux) expect(session.output.snapshot().data.text).toBe(produced);
        }
      )
    );
  });
});

import fc from 'fast-check';
import { describe, it } from 'vitest';
import { z } from 'zod';
import type { ContractClient } from '../api/client';
import { defineContract, procedure } from '../api/define';
import { queuedClient } from './queued-client';

/**
 * Laws of a queued client's readiness, model-based over calls and readiness attempts that
 * succeed or fail in any order:
 *
 * - With `retryReadinessOnFailure`, a failed attempt is forgotten: the next call starts a new one.
 *   Concurrent calls share the attempt in flight, every call settles with the outcome of the
 *   attempt it joined (and, when it succeeds, with its own input passed through), and once an
 *   attempt succeeds no new attempt is ever started.
 * - Without it, readiness is attempted once, and every call settles with that one outcome.
 *
 * Not covered: a call aborted while it waits for readiness (its signal is honoured only once the
 * client is ready; a known open issue), and endpoint kinds other than procedures.
 *
 * Guards:
 * - 41a16be3b2 allow retrying failed client readiness (one failed readiness failed every later
 *   call forever)
 */
const contract = defineContract({ ping: procedure({ input: z.string(), output: z.string() }) });
type Client = ContractClient<{ readonly ping: (typeof contract)['ping'] }>;

type Attempt = {
  index: number;
  state: 'pending' | 'ok' | 'failed';
  resolve: (client: Client) => void;
  reject: (error: Error) => void;
};
type Call = { attempt: number; outcome: 'pending' | 'ok' | 'failed' };

class World {
  readonly attempts: Attempt[] = [];
  readonly calls: Call[] = [];
  readonly client: Client;

  constructor(readonly retry: boolean) {
    this.client = queuedClient(
      contract,
      () =>
        new Promise<Client>((resolve, reject) => {
          this.attempts.push({ index: this.attempts.length, state: 'pending', resolve, reject });
        }),
      { retryReadinessOnFailure: retry }
    ) as Client;
  }

  /** The attempt a new call must join, by the law. */
  expectedAttempt(): number {
    const last = this.attempts.at(-1);
    if (!last) return 0;
    if (last.state === 'failed' && this.retry) return this.attempts.length;
    return last.index;
  }
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
};

type Cmd = fc.AsyncCommand<Record<string, never>, World>;
const cmd = (name: string, run: (world: World) => void): Cmd => ({
  check: () => true,
  async run(_model, world) {
    run(world);
    await flush();
    for (const call of world.calls) {
      const attempt = world.attempts[call.attempt];
      const want = attempt?.state === 'pending' || !attempt ? 'pending' : attempt.state;
      if (call.outcome !== want) {
        throw new Error(`a call on attempt ${call.attempt} (${want}) settled ${call.outcome}`);
      }
    }
  },
  toString: () => name,
});

const commands = [
  fc.constant(
    cmd('call', (w) => {
      const call: Call = { attempt: w.expectedAttempt(), outcome: 'pending' };
      w.calls.push(call);
      const before = w.attempts.length;
      // Each call carries its own input; the ready client echoes it, so a call that resolves
      // with anything else reached the client with the wrong arguments.
      const input = `call-${w.calls.length}`;
      void w.client.ping(input).then(
        (output) => (call.outcome = output === input ? 'ok' : 'failed'),
        () => (call.outcome = 'failed')
      );
      const started = w.attempts.length - before;
      const wanted = call.attempt === before ? 1 : 0;
      if (started !== wanted) {
        throw new Error(`a call started ${started} readiness attempt(s), expected ${wanted}`);
      }
    })
  ),
  fc.constant(
    cmd('ready', (w) => {
      const attempt = w.attempts.find((entry) => entry.state === 'pending');
      if (!attempt) return;
      attempt.state = 'ok';
      attempt.resolve({ ping: async (input: string) => input } as unknown as Client);
    })
  ),
  fc.constant(
    cmd('fail', (w) => {
      const attempt = w.attempts.find((entry) => entry.state === 'pending');
      if (!attempt) return;
      attempt.state = 'failed';
      attempt.reject(new Error('worker failed to start'));
    })
  ),
];

describe('queued client readiness (model-based)', () => {
  it.each([true, false])('retryReadinessOnFailure: %s', async (retry) => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 20 }), async (cmds) => {
        await fc.asyncModelRun(() => ({ model: {}, real: new World(retry) }), cmds);
      })
    );
  });
});

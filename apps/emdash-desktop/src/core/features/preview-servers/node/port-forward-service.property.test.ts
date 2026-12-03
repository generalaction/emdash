// Model-based property for PortForwardService tunnel lifetimes: for every interleaving of open,
// stop and tunnel completions (including Stop while a tunnel is still opening), exactly the live
// forwards hold one open tunnel, every tunnel closes at most once, and callbacks of a closed
// tunnel never reach the service's listeners while those of a live one do. Each command updates
// a small model and checks the service against it right after it runs; every run ends with a
// fixed open-settle-stop tail, so each run checks the callbacks of at least one closed tunnel.
//
// Guards (parts of 6ff9f9d725, #3127):
// - 6ff9f9d725 registration: a forward is registered before its tunnel opens, so a second open
//   of the same id joins the pending one and Stop during opening cancels it (neither leaks a
//   tunnel)
// - 6ff9f9d725 stale callbacks: `isCurrent()` drops callbacks from a tunnel whose forward was
//   stopped or replaced
// Not claimed: the explicit "close a tunnel that resolves after Stop" branch; `Scope.add` on a
// disposed scope already runs the cleanup, so removing that branch alone changes nothing here.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { SshClientProxy } from '@core/services/ssh/node/lifecycle/ssh-client-proxy';
import { PortForwardService } from './port-forward-service';
import type { OpenPortForwardTunnelOptions, PortForwardTunnel } from './port-forward-tunnel';

const proxy: Pick<SshClientProxy, 'openTcpChannel' | 'isConnected'> = {
  isConnected: true,
  async openTcpChannel() {
    throw new Error('unused');
  },
};

const forwardIds = ['f1', 'f2'] as const;
type ForwardId = (typeof forwardIds)[number];
const workspaceOf = (id: ForwardId) => (id === 'f1' ? 'w1' : 'w2');

/** One `openTunnel` call made by the service, in call order (`n` counts from 1). */
type Attempt = {
  n: number;
  id: ForwardId;
  fail: boolean;
  settled: boolean;
  tunnel?: FakeTunnel;
};
type FakeTunnel = { closes: number; options: OpenPortForwardTunnelOptions };

/**
 * The model: per id, the open that owns it. `attempt` is the number of the `openTunnel` call it
 * makes (one per new owner; a second open while one is pending or live joins it), `ok` whether
 * that call succeeds, and `settled` whether it has completed.
 */
type Model = {
  owners: Map<ForwardId, { attempt: number; ok: boolean; settled: boolean }>;
  attempts: number;
};

type Real = {
  s: fc.Scheduler;
  service: PortForwardService;
  attempts: Attempt[];
  events: string[];
  running: Promise<unknown>[];
  /** Attempts already folded into the model. */
  seen: Set<number>;
};

// `open()` starts the tunnel one microtask later, and stop/dispose chains take a few more. Drain
// them so the next check sees each tunnel either opening (scheduled) or settled.
const drainMicrotasks = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

/** Folds attempts that completed since the last check into the model. */
function observeSettled(model: Model, real: Real): void {
  for (const attempt of real.attempts) {
    if (!attempt.settled || real.seen.has(attempt.n)) continue;
    real.seen.add(attempt.n);
    const owner = model.owners.get(attempt.id);
    if (owner?.attempt !== attempt.n) continue;
    // A failed open leaves nothing live.
    if (attempt.fail) model.owners.delete(attempt.id);
    else owner.settled = true;
  }
}

/** The service agrees with the model: tunnels, closes and which callbacks reach listeners. */
function checkAgainstModel(model: Model, real: Real): void {
  expect(real.attempts.length, 'openTunnel calls').toBe(model.attempts);
  for (const attempt of real.attempts) {
    if (attempt.tunnel)
      expect(attempt.tunnel.closes, `closes #${attempt.n}`).toBeLessThanOrEqual(1);
  }
  for (const id of forwardIds) {
    const owner = model.owners.get(id);
    const open = real.attempts.filter((a) => a.id === id && a.tunnel?.closes === 0).map((a) => a.n);
    expect(open, `open tunnels for ${id}`).toEqual(
      owner?.ok && owner.settled ? [owner.attempt] : []
    );
  }

  // Callbacks of closed tunnels never reach the listeners; those of open tunnels do.
  const fire = (tunnel: FakeTunnel) => {
    tunnel.options.onConnectionError?.(new Error('late'));
    tunnel.options.onProbeResult?.({ listening: true, families: [] });
    tunnel.options.onConnectionEstablished?.();
  };
  for (const attempt of real.attempts) {
    if (!attempt.tunnel) continue;
    real.events.length = 0;
    fire(attempt.tunnel);
    expect(real.events, `callbacks from tunnel #${attempt.n}`).toEqual(
      attempt.tunnel.closes > 0
        ? []
        : [`error ${attempt.id}`, `probe ${attempt.id}`, `established ${attempt.id}`]
    );
  }
  real.events.length = 0;
}

type Cmd = fc.AsyncCommand<Model, Real>;

class OpenCommand implements Cmd {
  constructor(
    readonly id: ForwardId,
    readonly fail: boolean
  ) {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    if (!model.owners.has(this.id)) {
      model.attempts += 1;
      model.owners.set(this.id, { attempt: model.attempts, ok: !this.fail, settled: false });
    }
    real.running.push(
      real.service
        .open({
          id: this.id,
          projectId: 'p',
          workspaceId: workspaceOf(this.id),
          connectionId: 'ssh',
          proxy,
          remotePort: 5000 + Number(this.id.slice(1)),
          // Carries this open's outcome to the fake tunnel adapter.
          preferredLocalPort: this.fail ? 1 : 0,
        })
        .catch(() => undefined)
    );
    await drainMicrotasks();
    observeSettled(model, real);
    checkAgainstModel(model, real);
  }
  toString = () => `open(${this.id}${this.fail ? ', fails' : ''})`;
}

class StopCommand implements Cmd {
  constructor(readonly id: ForwardId) {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    model.owners.delete(this.id);
    real.running.push(real.service.stop(this.id));
    await drainMicrotasks();
    observeSettled(model, real);
    checkAgainstModel(model, real);
  }
  toString = () => `stop(${this.id})`;
}

class StopWorkspaceCommand implements Cmd {
  constructor(readonly workspaceId: 'w1' | 'w2') {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    for (const id of forwardIds) {
      if (workspaceOf(id) === this.workspaceId) model.owners.delete(id);
    }
    real.running.push(real.service.stopForWorkspace('p', this.workspaceId));
    await drainMicrotasks();
    observeSettled(model, real);
    checkAgainstModel(model, real);
  }
  toString = () => `stopForWorkspace(${this.workspaceId})`;
}

/** Completes one pending tunnel (the scheduler picks which), or all of them. */
class SettleCommand implements Cmd {
  constructor(readonly all: boolean) {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    do {
      if (real.s.count() === 0) break;
      await real.s.waitOne();
      await drainMicrotasks();
      observeSettled(model, real);
      checkAgainstModel(model, real);
    } while (this.all);
  }
  toString = () => (this.all ? 'settleAll' : 'settleOne');
}

// Opens and stops dominate so stops often land while a tunnel is still opening; most opens
// succeed so there are tunnels to close.
const commands = fc.commands(
  [
    fc
      .record({ id: fc.constantFrom(...forwardIds), fail: fc.constantFrom(false, false, true) })
      .map(({ id, fail }) => new OpenCommand(id, fail)),
    fc.constantFrom(...forwardIds).map((id) => new OpenCommand(id, false)),
    fc.constantFrom(...forwardIds).map((id) => new StopCommand(id)),
    fc.constantFrom(...forwardIds).map((id) => new StopCommand(id)),
    fc.constantFrom('w1' as const, 'w2' as const).map((w) => new StopWorkspaceCommand(w)),
    fc.constant(new SettleCommand(false)),
    fc.constant(new SettleCommand(false)),
  ],
  { maxCommands: 16 }
);

describe('PortForwardService (property)', () => {
  it('for every interleaving of open, stop and late tunnel completions, exactly the live forwards hold one open tunnel and only live tunnels reach listeners', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), commands, async (s, cmds) => {
        const attempts: Attempt[] = [];
        const events: string[] = [];
        let nextPort = 7000;
        const openTunnel = (options: OpenPortForwardTunnelOptions): Promise<PortForwardTunnel> => {
          const attempt: Attempt = {
            n: attempts.length + 1,
            id: options.remotePort === 5001 ? 'f1' : 'f2',
            fail: options.preferredLocalPort === 1,
            settled: false,
          };
          attempts.push(attempt);
          // Ignores the abort signal on purpose: the tunnel may complete after Stop.
          return s.schedule(Promise.resolve(), `tunnel #${attempt.n} ${attempt.id}`).then(() => {
            attempt.settled = true;
            if (attempt.fail) throw new Error(`open ${attempt.id} failed`);
            const tunnel: FakeTunnel = { closes: 0, options };
            attempt.tunnel = tunnel;
            return {
              localPort: nextPort++,
              close: async () => {
                tunnel.closes += 1;
              },
            };
          });
        };
        const service = new PortForwardService({
          openTunnel,
          onConnectionError: (id) => events.push(`error ${id}`),
        });
        service.onProbeResult((id) => events.push(`probe ${id}`));
        service.onConnectionEstablished((id) => events.push(`established ${id}`));

        const model: Model = { owners: new Map(), attempts: 0 };
        const real: Real = { s, service, attempts, events, running: [], seen: new Set() };
        await fc.asyncModelRun(() => ({ model, real }), cmds);
        // A fixed tail: a tunnel that opens and is then stopped, so its callbacks are checked.
        await fc.asyncModelRun(
          () => ({ model, real }),
          [
            new StopCommand('f1'),
            new OpenCommand('f1', false),
            new SettleCommand(true),
            new StopCommand('f1'),
          ]
        );
        await s.waitFor(Promise.all(real.running));
        expect(
          attempts.some((a) => (a.tunnel?.closes ?? 0) > 0),
          'a closed tunnel'
        ).toBe(true);

        // Cleanup so the next run starts from nothing.
        await s.waitFor(
          Promise.all([service.stopForWorkspace('p', 'w1'), service.stopForWorkspace('p', 'w2')])
        );
      })
    );
  });
});

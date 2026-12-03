// Model-based property for PortForwardService tunnel lifetimes: for every interleaving of open,
// stop and tunnel completions (including Stop while a tunnel is still opening), exactly the live
// forwards hold one open tunnel, every tunnel closes at most once, and callbacks of a closed
// tunnel never reach the service's listeners while those of a live one do.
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

type Cmd =
  | { type: 'open'; id: string; fail: boolean }
  | { type: 'stop'; id: string }
  | { type: 'stopWorkspace'; workspaceId: string }
  | { type: 'settleOne' };

const forwardIds = fc.constantFrom('f1', 'f2');
const workspaceOf = (id: string) => (id === 'f1' ? 'w1' : 'w2');

// Opens and stops dominate so stops often land while a tunnel is still opening; most opens
// succeed so there are tunnels to close.
const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant('open' as const),
      id: forwardIds,
      fail: fc.constantFrom(false, false, true),
    }),
  },
  { weight: 3, arbitrary: fc.record({ type: fc.constant('stop' as const), id: forwardIds }) },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant('stopWorkspace' as const),
      workspaceId: fc.constantFrom('w1', 'w2'),
    }),
  },
  { weight: 3, arbitrary: fc.constant({ type: 'settleOne' as const }) }
);

type FakeTunnel = { id: string; closes: number; options: OpenPortForwardTunnelOptions };

// `open()` starts the tunnel one microtask later, and stop/dispose chains take a few more. Drain
// them so the next command sees each tunnel either opening (scheduled) or settled.
const drainMicrotasks = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

describe('PortForwardService (property)', () => {
  it('for every interleaving of open, stop and late tunnel completions, exactly the live forwards hold one open tunnel and only live tunnels reach listeners', async () => {
    let runs = 0;
    let runsWithClosedTunnel = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(cmd, { minLength: 4, maxLength: 16 }),
        async (s, cmds) => {
          runs += 1;
          const tunnels: FakeTunnel[] = [];
          const events: string[] = [];
          let nextPort = 7000;
          const openTunnel = (
            options: OpenPortForwardTunnelOptions
          ): Promise<PortForwardTunnel> => {
            const id = `f${options.remotePort - 5000}`;
            const fail = options.preferredLocalPort === 1;
            // Ignores the abort signal on purpose: the tunnel may complete after Stop.
            return s.schedule(Promise.resolve(), `tunnel ${id}${fail ? ' fails' : ''}`).then(() => {
              if (fail) throw new Error(`open ${id} failed`);
              const tunnel: FakeTunnel = { id, closes: 0, options };
              tunnels.push(tunnel);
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

          // The model: per id, the generation of the open that owns it and whether that open
          // succeeds. A second open while one is pending or live joins it.
          const live = new Map<string, { gen: number; ok: boolean }>();
          let gen = 0;
          const running: Promise<unknown>[] = [];
          for (const c of cmds) {
            switch (c.type) {
              case 'open': {
                let owner = live.get(c.id);
                if (!owner) {
                  owner = { gen: ++gen, ok: !c.fail };
                  live.set(c.id, owner);
                }
                const ownerGen = owner.gen;
                running.push(
                  service
                    .open({
                      id: c.id,
                      projectId: 'p',
                      workspaceId: workspaceOf(c.id),
                      connectionId: 'ssh',
                      proxy,
                      remotePort: 5000 + Number(c.id.slice(1)),
                      // Carries this open's outcome to the fake tunnel adapter.
                      preferredLocalPort: c.fail ? 1 : 0,
                    })
                    .then(
                      () => undefined,
                      () => {
                        // A failed open leaves nothing live (a cancelled one was already removed).
                        if (live.get(c.id)?.gen === ownerGen) live.delete(c.id);
                      }
                    )
                );
                break;
              }
              case 'stop':
                live.delete(c.id);
                running.push(service.stop(c.id));
                break;
              case 'stopWorkspace':
                for (const id of [...live.keys()]) {
                  if (workspaceOf(id) === c.workspaceId) live.delete(id);
                }
                running.push(service.stopForWorkspace('p', c.workspaceId));
                break;
              case 'settleOne':
                if (s.count() > 0) await s.waitOne();
                break;
            }
            await drainMicrotasks();
          }
          await s.waitFor(Promise.all(running));
          // Let tunnels that nobody awaits any more (their forward was stopped) complete late.
          while (s.count() > 0) {
            await s.waitOne();
            await drainMicrotasks();
          }

          for (const tunnel of tunnels) expect(tunnel.closes).toBeLessThanOrEqual(1);
          for (const id of ['f1', 'f2']) {
            const open = tunnels.filter((tunnel) => tunnel.id === id && tunnel.closes === 0);
            expect(open.length, `open tunnels for ${id}`).toBe(live.get(id)?.ok === true ? 1 : 0);
          }

          // Callbacks of closed tunnels never reach the listeners; those of open tunnels do.
          const fire = (tunnel: FakeTunnel) => {
            tunnel.options.onConnectionError?.(new Error('late'));
            tunnel.options.onProbeResult?.({ listening: true, families: [] });
            tunnel.options.onConnectionEstablished?.();
          };
          const closed = tunnels.filter((tunnel) => tunnel.closes > 0);
          if (closed.length > 0) runsWithClosedTunnel += 1;
          events.length = 0;
          for (const tunnel of closed) fire(tunnel);
          expect(events, 'callbacks from closed tunnels').toEqual([]);
          for (const tunnel of tunnels.filter((t) => t.closes === 0)) {
            events.length = 0;
            fire(tunnel);
            expect(events).toEqual([
              `error ${tunnel.id}`,
              `probe ${tunnel.id}`,
              `established ${tunnel.id}`,
            ]);
          }

          // Cleanup so the next run starts from nothing.
          await s.waitFor(
            Promise.all([service.stopForWorkspace('p', 'w1'), service.stopForWorkspace('p', 'w2')])
          );
        }
      )
    );
    // The closing paths (and so the stale-callback check) are exercised, not dead code: about
    // half of all runs close a tunnel. Too few runs to judge a share below 50.
    if (runs >= 50) expect(runsWithClosedTunnel / runs).toBeGreaterThan(0.35);
  });
});

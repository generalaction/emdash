import { PassThrough } from 'node:stream';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';

// Isolation of replicated state, as a property: after updates and snapshots are applied,
// nothing the producer, the transport or another subscriber still holds shares mutable
// structure with a replica's state. Runs in production mode, where Immer does not freeze, so a
// shared object would show up as a changed replica. Each test file runs in its own module
// context, so setting NODE_ENV before loading Wire affects this file only.
process.env.NODE_ENV = 'production';

type Item = { id: number; tags: string[]; nested: { v: string; list: Array<{ n: number }> } };
type State = { items: Item[]; meta: { title: string; counts: Record<string, number> } };

function random(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

/** Overwrites every value reachable from `root`, in place, ignoring anything frozen. */
function tamper(root: unknown): void {
  const seen = new Set<object>();
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node !== 'object' || node === null || seen.has(node)) continue;
    seen.add(node);
    try {
      if (Array.isArray(node)) {
        for (const child of node) pending.push(child);
        node.push('TAMPERED');
        continue;
      }
      for (const key of Object.keys(node)) {
        const child = (node as Record<string, unknown>)[key];
        pending.push(child);
        if (typeof child !== 'object' || child === null) {
          (node as Record<string, unknown>)[key] = 'TAMPERED';
        }
      }
      (node as Record<string, unknown>).tampered = true;
    } catch {
      // Frozen: cannot be changed, so cannot leak a change.
    }
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const TRANSPORTS = ['memory', 'stream', 'port', 'direct'] as const;
type TransportKind = (typeof TRANSPORTS)[number];

describe('replicated state isolation (NODE_ENV=production)', () => {
  it('shares no mutable structure with the producer, the transport or other subscribers', async () => {
    const { z } = await import('zod');
    const api = await import('../../api');
    const { client } = await import('../../rpc/client');
    const { createController } = await import('../../rpc/controller');
    const { createLiveModelReplicaCache } = await import('./replica');
    const { LiveStateClient, LiveStateSource } = await import('../state');
    const { resyncRetry } = await import('../follower');
    const { streamTransport } = await import('../../api/transports/stream');
    const { domPortTransport } = await import('../../api/transports/dom-port');

    const contract = api.defineContract({
      model: api.liveModel({
        key: z.object({ id: z.string() }),
        states: { state: api.liveState({ data: z.any() }) },
      }),
    });

    async function world(kind: TransportKind, subscribers: number) {
      const source = new LiveStateSource<State>({ items: [], meta: { title: 't', counts: {} } }, 1);
      const emitted: unknown[] = [];
      source.subscribe((update) => emitted.push(update));
      const cleanup: Array<() => unknown> = [];
      let replicas: Array<{ current(): unknown; refresh(): Promise<void> }>;
      if (kind === 'direct') {
        // No transport: clients fed straight from the source, as in-process code may do.
        replicas = Array.from({ length: subscribers }, () => {
          const c: InstanceType<typeof LiveStateClient<State>> = new LiveStateClient<State>(
            undefined,
            async () => source.snapshot(),
            () => {},
            { onResyncFailed: resyncRetry() }
          );
          c.seed(source.snapshot());
          cleanup.push(source.subscribe((update) => c.applyUpdate(update)));
          cleanup.push(() => c.dispose());
          return { current: () => c.getSnapshot(), refresh: () => c.refresh() };
        });
      } else {
        let left: unknown;
        let right: unknown;
        if (kind === 'memory') {
          const pair = api.memoryTransportPair();
          left = pair.left;
          right = pair.right;
        } else if (kind === 'stream') {
          const a = new PassThrough();
          const b = new PassThrough();
          left = streamTransport(b, a);
          right = streamTransport(a, b);
        } else {
          // A real MessagePort: postMessage structured-clones, as Electron's ports do.
          const channel = new MessageChannel();
          left = domPortTransport(channel.port1 as never);
          right = domPortTransport(channel.port2 as never);
          cleanup.push(() => channel.port1.close());
        }
        const provider = {
          kind: 'liveModelProvider' as const,
          contract: contract.model,
          resolveState: () => source,
          runMutation: async () => {
            throw new Error('no mutations');
          },
        };
        cleanup.push(api.serve(right as never, createController(contract, { model: provider })));
        const remote = client(contract, api.connect(left as never));
        // Every replica attaches the same topic on one connection: one frame, N subscribers.
        replicas = [];
        for (let i = 0; i < subscribers; i += 1) {
          const cache = createLiveModelReplicaCache(contract.model, remote.model);
          const instance = await cache.acquire({ id: 'k' }).ready();
          const state = instance.states.state;
          cleanup.push(() => cache.dispose());
          replicas.push({ current: () => state.current(), refresh: () => state.refresh() });
        }
      }
      return {
        source,
        emitted,
        replicas,
        async dispose() {
          for (const fn of cleanup.reverse()) await fn();
        },
      };
    }

    function step(source: InstanceType<typeof LiveStateSource<State>>, next: () => number) {
      const roll = next();
      const item = (): Item => ({
        id: Math.floor(next() * 1000),
        tags: ['a', 'b'],
        nested: { v: 'x', list: [{ n: 1 }] },
      });
      if (roll < 0.35) source.produce((draft) => void draft.items.push(item()));
      else if (roll < 0.55)
        source.produce((draft) => {
          const target = draft.items[Math.floor(next() * draft.items.length)];
          if (target) target.nested = { v: `v${Math.floor(next() * 100)}`, list: [{ n: 2 }] };
          else draft.items.push(item());
        });
      else if (roll < 0.65) source.produce((draft) => void draft.items.splice(0, 1));
      else if (roll < 0.75)
        source.produce((draft) => {
          draft.meta.counts[`k${Math.floor(next() * 5)}`] = Math.floor(next() * 10);
        });
      else if (roll < 0.9)
        source.replace({ items: [item(), item()], meta: { title: 'r', counts: { a: 1 } } });
      // A new generation: replicas resync from a snapshot on the next update.
      else source.reseed({ items: [item()], meta: { title: 's', counts: {} } });
    }

    const failures: string[] = [];
    let worlds = 0;
    for (const kind of TRANSPORTS) {
      for (const subscribers of [1, 2, 3]) {
        for (let seed = 1; seed <= 60; seed += 1) {
          const next = random(seed * 31 + subscribers);
          const w = await world(kind, subscribers);
          worlds += 1;
          // A hang guard, not a timing assertion: a world that never settles fails by name.
          let guard: ReturnType<typeof setTimeout> | undefined;
          const hung = new Promise<'hung'>((resolve) => {
            guard = setTimeout(() => resolve('hung'), 10_000);
          });
          const body = (async () => {
            for (let i = 0; i < 8; i += 1) {
              step(w.source, next);
              await settle();
            }
            // Bring everyone up to date (a reseed may still be pending) and check convergence.
            w.source.produce((draft) => void (draft.meta.title = 'final'));
            await settle();
            const expected = JSON.stringify(w.source.snapshot().data);
            for (const [index, replica] of w.replicas.entries()) {
              if (JSON.stringify(replica.current()) !== expected) {
                await replica.refresh();
                await settle();
              }
              if (JSON.stringify(replica.current()) !== expected)
                failures.push(`${kind}/${subscribers}/${seed}: replica ${index} did not converge`);
            }
            let recorded: string[] = [];
            const record = () => {
              recorded = w.replicas.map((replica) => JSON.stringify(replica.current()));
            };
            const check = (what: string, except?: number) => {
              for (const [index, replica] of w.replicas.entries()) {
                if (index === except) continue;
                if (JSON.stringify(replica.current()) !== recorded[index])
                  failures.push(`${kind}/${subscribers}/${seed}: ${what} changed replica ${index}`);
              }
            };
            // The producer: its state and every update it emitted.
            record();
            tamper((w.source as unknown as { current: unknown }).current);
            tamper(w.emitted);
            check('the producer');
            // Each subscriber, in turn: everything reachable from its state.
            for (const [index, replica] of w.replicas.entries()) {
              record();
              tamper(replica.current());
              check(`subscriber ${index}`, index);
            }
          })();
          try {
            if ((await Promise.race([body, hung])) === 'hung')
              failures.push(`${kind}/${subscribers}/${seed}: did not settle`);
          } finally {
            clearTimeout(guard);
            await w.dispose();
          }
          if (failures.length >= 10) break;
        }
      }
    }
    expect(process.env.NODE_ENV).toBe('production');
    expect(worlds).toBeGreaterThan(0);
    expect(failures).toEqual([]);
  }, 600_000);
});

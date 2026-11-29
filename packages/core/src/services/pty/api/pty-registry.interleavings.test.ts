import { describe, expect, it } from 'vitest';
import { FakePtyProcess } from '#services/pty/testing';
import { PtyRegistry } from './pty-registry';
import type { PtySession } from './pty-session';
import type { PtySpawnSpec } from './types';

/**
 * Randomized interleavings of overlapping creates (replace and non-replace), disposes, killAll,
 * spawns resolving or rejecting in any order, and process output and exits, for several keys.
 * Every spawn is gated and released explicitly by the seeded schedule.
 */

const SEEDS = Number(process.env.PTY_REGISTRY_INTERLEAVING_SEEDS ?? 4000);
const STEPS = 30;
const KEYS = ['a', 'b'];

const spec: PtySpawnSpec = {
  invocation: { kind: 'argv', executable: 'agent', argv: [] },
  cwd: '/tmp',
  env: {},
  cols: 80,
  rows: 24,
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function drain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface Create {
  id: number;
  key: string;
  replace: boolean;
  /** Set when this create's spawn resolved. */
  proc?: FakePtyProcess;
  settled: boolean;
  session?: PtySession;
  error?: Error;
  exits: number;
  changes: number;
}

describe('PtyRegistry randomized interleavings', () => {
  it(`keeps the newest claim registered across ${SEEDS} seeded schedules`, async () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const random = mulberry32(seed);
      const gates: Array<{ create: Create; settle(reject: boolean): void }> = [];
      const creates: Create[] = [];
      /** Per key: the id of the last create issued before the key's latest dispose. */
      const resetAt = new Map<string, number>();
      let pid = 1;
      let pendingCreate: Create | null = null;
      const registry = new PtyRegistry(
        {
          spawn: () =>
            new Promise((resolve, reject) => {
              const create = pendingCreate!;
              gates.push({
                create,
                settle: (fail) => {
                  if (fail) return reject(new Error('spawn failed'));
                  create.proc = new FakePtyProcess(pid++, { exitOnKill: random() < 0.5 });
                  resolve(create.proc);
                },
              });
            }),
        },
        {
          onSessionChanged: (key, session) => {
            const owner = creates.find((c) => c.session !== undefined && c.session === session);
            if (owner) owner.changes += 1;
            if (session) expect(registry.get(key)).toBe(session);
          },
        }
      );
      const trail: string[] = [];

      const check = () => {
        for (const key of KEYS) {
          const registered = registry.get(key);
          if (!registered) continue;
          // The registered session belongs to the newest successful create for the key.
          const owner = creates.find((c) => c.session === registered)!;
          expect(owner, `${key} registered by an unknown create`).toBeDefined();
          const newer = creates.filter((c) => c.key === key && c.id > owner.id && c.replace);
          for (const c of newer) {
            expect(c.settled && c.error !== undefined, `create #${c.id} superseded`).toBe(true);
          }
          expect(owner.proc!.killCount).toBe(0);
        }
        for (const c of creates) {
          // A process never becomes two sessions and is killed at most once.
          if (c.proc) expect(c.proc.killCount).toBeLessThanOrEqual(1);
        }
      };

      try {
        for (let step = 0; step < STEPS; step += 1) {
          const r = random();
          const key = KEYS[Math.floor(random() * KEYS.length)]!;
          if (r < 0.35) {
            const create: Create = {
              id: creates.length + 1,
              key,
              replace: random() < 0.8,
              settled: false,
              exits: 0,
              changes: 0,
            };
            creates.push(create);
            trail.push(`create${create.replace ? '' : '!'}(${key})#${create.id}`);
            pendingCreate = create;
            void registry
              .create(key, spec, {
                replaceExisting: create.replace,
                onExit: () => {
                  create.exits += 1;
                  // Exit callbacks act only for the registered session.
                  expect(registry.get(key)).toBe(create.session);
                },
              })
              .then(
                (session) => {
                  create.session = session;
                  create.settled = true;
                },
                (error: Error) => {
                  create.error = error;
                  create.settled = true;
                }
              );
            pendingCreate = null;
          } else if (r < 0.75) {
            if (gates.length > 0) {
              const [gate] = gates.splice(Math.floor(random() * gates.length), 1);
              trail.push(`settle#${gate!.create.id}`);
              gate!.settle(random() < 0.2);
            }
          } else if (r < 0.83) {
            trail.push(`dispose(${key})`);
            registry.dispose(key);
            resetAt.set(key, creates.length);
          } else if (r < 0.86) {
            trail.push('killAll');
            registry.killAll();
            for (const k of KEYS) resetAt.set(k, creates.length);
          } else {
            const live = creates.filter((c) => c.proc && !c.proc.isExited);
            if (live.length > 0) {
              const c = live[Math.floor(random() * live.length)]!;
              const registered = registry.get(c.key) === c.session && c.session !== undefined;
              const exitsBefore = c.exits;
              trail.push(`exit#${c.id}`);
              c.proc!.emitExit({ exitCode: 0, signal: null });
              await drain();
              expect(c.exits).toBe(registered ? exitsBefore + 1 : exitsBefore);
            }
          }
          await drain();
          check();
        }
        while (gates.length > 0) gates.shift()!.settle(false);
        await drain();
        await drain();
        check();
        for (const key of KEYS) {
          // The newest create accepted after the key's last dispose decides the entry.
          const accepted = creates.filter(
            (c) =>
              c.key === key &&
              c.id > (resetAt.get(key) ?? 0) &&
              !/already exists/.test(String(c.error))
          );
          const newest = accepted.at(-1);
          const registered = registry.get(key);
          if (newest && !newest.error) expect(registered, `${key} newest`).toBe(newest.session);
          else expect(registered, `${key} after failed newest`).toBeUndefined();
        }
        registry.killAll();
        // Every spawned process is disposed exactly once.
        for (const c of creates) if (c.proc) expect(c.proc.killCount, `#${c.id}`).toBe(1);
      } catch (error) {
        throw new Error(`seed ${seed}: ${String(error)}\n${trail.join(' ')}`, { cause: error });
      }
    }
  }, 600_000);
});

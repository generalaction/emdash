import fc from 'fast-check';
import { afterEach, describe, it, vi } from 'vitest';
import { LiveLogSource } from './log';
import { LiveStateSource } from './state';

/**
 * Law: within one source, a cursor names one state. For every sequence of mutations and reseeds,
 * under any wall clock (repeating, standing still or going backwards), no two snapshots with the
 * same (generation, sequence) carry different data. Followers rely on it: an update whose
 * generation and base sequence match their cursor is applied as a continuation.
 *
 * Not covered: more than one source instance. Two sources created for one topic in the same
 * millisecond reuse a generation (a known open issue); this property cannot see that.
 *
 * Guards:
 * - c5ce12aa89 fix(wire): give every LiveStateSource reseed a new generation (two reseeds in one
 *   millisecond reused the generation)
 * - 86f08a18a9 fix(wire): advance log generations on rapid resets (same, for LiveLogSource)
 */

type Op = { kind: 'change'; value: number } | { kind: 'reseed' };

const ops = fc.array(
  fc.oneof(
    fc.record({ kind: fc.constant('change' as const), value: fc.integer({ min: 0, max: 3 }) }),
    fc.record({ kind: fc.constant('reseed' as const) })
  ),
  { minLength: 1, maxLength: 20 }
);
/** Wall-clock readings handed out in turn: few distinct values, so repeats are common. */
const clockReadings = fc.array(fc.integer({ min: 1_000, max: 1_003 }), {
  minLength: 1,
  maxLength: 20,
});

function mockClock(readings: number[]): void {
  let index = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => readings[index++ % readings.length]!);
}

function checkCursorsNameOneState(
  snapshots: Array<{ generation: number; sequence: number; data: unknown }>
): void {
  const seen = new Map<string, string>();
  for (const snapshot of snapshots) {
    const key = `${snapshot.generation}:${snapshot.sequence}`;
    const data = JSON.stringify(snapshot.data);
    const previous = seen.get(key);
    if (previous !== undefined && previous !== data) {
      throw new Error(`cursor ${key} named both ${previous} and ${data}`);
    }
    seen.set(key, data);
  }
}

describe('a live cursor names one state', () => {
  afterEach(() => vi.restoreAllMocks());

  it('LiveStateSource', () => {
    fc.assert(
      fc.property(ops, clockReadings, (operations: Op[], readings) => {
        mockClock(readings);
        const source = new LiveStateSource<{ items: number[] }>({ items: [] });
        const snapshots = [source.snapshot()];
        for (const op of operations) {
          if (op.kind === 'change') source.produce((draft) => void draft.items.push(op.value));
          else source.reseed({ items: [] });
          snapshots.push(source.snapshot());
        }
        vi.restoreAllMocks();
        checkCursorsNameOneState(snapshots);
      })
    );
  });

  it('LiveLogSource', () => {
    fc.assert(
      fc.property(ops, clockReadings, (operations: Op[], readings) => {
        mockClock(readings);
        const source = new LiveLogSource();
        const snapshots = [source.snapshot()];
        for (const op of operations) {
          if (op.kind === 'change') source.append(String(op.value));
          else source.reseed();
          snapshots.push(source.snapshot());
        }
        vi.restoreAllMocks();
        checkCursorsNameOneState(
          snapshots.map((snapshot) => ({
            ...snapshot,
            data: { ...snapshot.data, text: snapshot.data.text },
          }))
        );
      })
    );
  });
});

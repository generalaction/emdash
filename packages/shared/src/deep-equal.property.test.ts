import fc from 'fast-check';
import { describe, it } from 'vitest';
import { isDeepEqual } from './deep-equal';

// Laws of structural equality over JSON-style data. Run count and seed come from
// tooling/vitest/setup-fast-check.mjs (FC_NUM_RUNS, FC_SEED; fixed seed in CI).

const json = fc.jsonValue();

/** Rebuilds a value with every object's keys in reverse insertion order. */
function reverseKeyOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeyOrder);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, child]) => [key, reverseKeyOrder(child)])
    );
  }
  return value;
}

describe('isDeepEqual properties', () => {
  it('holds between a value and its structured clone', () => {
    fc.assert(fc.property(json, (value) => isDeepEqual(value, structuredClone(value))));
  });

  it('ignores the insertion order of object keys', () => {
    fc.assert(fc.property(json, (value) => isDeepEqual(value, reverseKeyOrder(value))));
  });

  it('is symmetric', () => {
    fc.assert(fc.property(json, json, (a, b) => isDeepEqual(a, b) === isDeepEqual(b, a)));
  });
});

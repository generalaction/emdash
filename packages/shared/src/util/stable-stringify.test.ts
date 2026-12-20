import { describe, expect, it } from 'vitest';
import { stableStringify } from './stable-stringify';

describe('stableStringify', () => {
  it('sorts object keys recursively while preserving array order', () => {
    expect(stableStringify({ b: 1, a: { d: 4, c: 3 }, list: [{ z: 2, y: 1 }] })).toBe(
      '{"a":{"c":3,"d":4},"b":1,"list":[{"y":1,"z":2}]}'
    );
  });

  it('honors toJSON() on Date, URL, and custom objects and sorts returned keys', () => {
    expect(
      stableStringify({
        at: new Date('2026-01-01T00:00:00.000Z'),
        url: new URL('https://example.com/a'),
        custom: { toJSON: () => ({ b: 2, a: 1 }) },
      })
    ).toBe(
      '{"at":"2026-01-01T00:00:00.000Z","custom":{"a":1,"b":2},"url":"https://example.com/a"}'
    );

    expect(stableStringify(new Date('2026-01-01T00:00:00.000Z'))).not.toBe(
      stableStringify(new Date('2026-12-31T00:00:00.000Z'))
    );
  });

  it('invokes toJSON() once per value without overflowing when toJSON returns a copy with toJSON', () => {
    let calls = 0;
    const selfCopying = {
      b: 2,
      a: 1,
      at: new Date('2026-01-01T00:00:00.000Z'),
      toJSON() {
        calls += 1;
        return { ...this };
      },
    };
    expect(stableStringify(selfCopying)).toBe('{"a":1,"at":"2026-01-01T00:00:00.000Z","b":2}');
    expect(calls).toBe(1);
  });

  it('invokes toJSON() at most once per JSON position when toJSON returns an object with its own toJSON', () => {
    const makeHooked = () => {
      const counts = { outer: 0, inner: 0 };
      const value = {
        toJSON() {
          counts.outer += 1;
          return {
            b: 2,
            data: 7,
            a: 1,
            toJSON() {
              counts.inner += 1;
              return 'alternate';
            },
          };
        },
      };
      return { value, counts };
    };

    // Top-level value
    const top = makeHooked();
    expect(stableStringify(top.value)).toBe('{"a":1,"b":2,"data":7}');
    expect(top.counts).toEqual({ outer: 1, inner: 0 });

    // Object field
    const field = makeHooked();
    expect(stableStringify({ z: field.value, a: true })).toBe(
      '{"a":true,"z":{"a":1,"b":2,"data":7}}'
    );
    expect(field.counts).toEqual({ outer: 1, inner: 0 });

    // Array item
    const item = makeHooked();
    expect(stableStringify([item.value, 42])).toBe('[{"a":1,"b":2,"data":7},42]');
    expect(item.counts).toEqual({ outer: 1, inner: 0 });

    // Nested child object defining its own toJSON() inside the returned object
    const nestedCounts = { parent: 0, parentSecond: 0, child: 0, childSecond: 0 };
    const nested = {
      toJSON() {
        nestedCounts.parent += 1;
        return {
          z: 9,
          child: {
            toJSON() {
              nestedCounts.child += 1;
              return {
                y: 2,
                x: 1,
                toJSON() {
                  nestedCounts.childSecond += 1;
                  return 'child-alternate';
                },
              };
            },
          },
          toJSON() {
            nestedCounts.parentSecond += 1;
            return 'parent-alternate';
          },
        };
      },
    };
    expect(stableStringify(nested)).toBe('{"child":{"x":1,"y":2},"z":9}');
    expect(nestedCounts).toEqual({ parent: 1, parentSecond: 0, child: 1, childSecond: 0 });
  });
});

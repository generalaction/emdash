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
    const selfCopying = {
      b: 2,
      a: 1,
      at: new Date('2026-01-01T00:00:00.000Z'),
      toJSON() {
        return { ...this };
      },
    };
    expect(stableStringify(selfCopying)).toBe('{"a":1,"at":"2026-01-01T00:00:00.000Z","b":2}');
  });
});

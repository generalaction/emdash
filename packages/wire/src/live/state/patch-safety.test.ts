import { describe, expect, it } from 'vitest';
import { assertSafePatches, hasOwnProtoKey, UnsafePatchError } from './patch-safety';

describe('assertSafePatches', () => {
  it.each([
    ['a non-array delta', '{"op":"add","path":["a"],"value":1}'],
    ['a non-object patch', '[1]'],
    ['an unknown op', '[{"op":"move","path":["a"]}]'],
    ['a missing path', '[{"op":"add","value":1}]'],
    ['a non-string segment', '[{"op":"add","path":[{"a":1}],"value":1}]'],
    ['__proto__ as the first segment', '[{"op":"add","path":["__proto__","x"],"value":1}]'],
    ['__proto__ as the last segment', '[{"op":"add","path":["a","__proto__"],"value":{}}]'],
    ['__proto__ in the middle', '[{"op":"replace","path":["a","__proto__","x"],"value":1}]'],
    [
      'constructor before the end',
      '[{"op":"add","path":["constructor","prototype","x"],"value":1}]',
    ],
    ['a nested constructor traversal', '[{"op":"add","path":["a","constructor","x"],"value":1}]'],
    [
      'an own __proto__ key in a value',
      '[{"op":"add","path":["a"],"value":{"__proto__":{"x":1}}}]',
    ],
    [
      'an own __proto__ key deep in a value',
      '[{"op":"replace","path":[],"value":{"a":[{"b":{"__proto__":{"x":1}}}]}}]',
    ],
  ])('rejects %s', (_label, json) => {
    expect(() => assertSafePatches(JSON.parse(json))).toThrow(UnsafePatchError);
  });

  it('rejects the whole batch when any patch is unsafe', () => {
    expect(() =>
      assertSafePatches(
        JSON.parse(
          '[{"op":"add","path":["ok"],"value":1},{"op":"add","path":["__proto__","x"],"value":1}]'
        )
      )
    ).toThrow(/Patch 1/);
  });

  it.each([
    ['a root replace', [{ op: 'replace', path: [], value: { a: 1 } }]],
    ['numeric and append segments', [{ op: 'add', path: ['list', 0, '-'], value: 1 }]],
    ['constructor as the last segment', [{ op: 'add', path: ['files', 'constructor'], value: 1 }]],
    ['prototype anywhere', [{ op: 'add', path: ['prototype', 'prototype'], value: 1 }]],
    [
      'other Object.prototype names',
      [{ op: 'add', path: ['hasOwnProperty', 'toString'], value: 1 }],
    ],
    ['removing a constructor key', [{ op: 'remove', path: ['files', 'constructor'] }]],
    [
      'values keyed constructor and prototype',
      [{ op: 'add', path: ['a'], value: { constructor: { prototype: { x: 1 } } } }],
    ],
    ['an empty batch', []],
  ])('accepts %s', (_label, patches) => {
    expect(() => assertSafePatches(patches)).not.toThrow();
  });
});

describe('hasOwnProtoKey', () => {
  it('ignores primitives, typed arrays and inherited prototypes', () => {
    expect(hasOwnProtoKey('__proto__')).toBe(false);
    expect(hasOwnProtoKey(new Uint8Array(4))).toBe(false);
    expect(hasOwnProtoKey(Object.create({ inherited: true }))).toBe(false);
  });

  it('terminates on cyclic values', () => {
    const value: Record<string, unknown> = { a: 1 };
    value.self = value;
    expect(hasOwnProtoKey(value)).toBe(false);
  });
});

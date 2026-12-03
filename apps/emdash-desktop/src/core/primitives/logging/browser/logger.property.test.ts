// Laws: for every JS value, renderer logging never throws and forwards one structured-cloneable,
// JSON-encodable line; for every logged JSON object, the forwarded line is the object as it was at
// call time with every own `__proto__` key dropped (at any depth), whatever the caller mutates
// afterwards; a renderer logger and its children log their bindings as they were at creation.
//
// The `__proto__` drop is the logger's contract, not a bug: `prepareFields` assigns each key onto
// a fresh `{}`, so an own `__proto__` sets that copy's prototype and is not written, and the host's
// `redactFields` drops it the same way on purpose (451e33e7f8, "Main dropped an own `__proto__`";
// asserted by `drops a top-level __proto__ key` in packages/shared/src/logger/node/index.test.ts).
//
// Guards: 8de407406f (#3490) prepare renderer log values synchronously and degrade BigInt,
//   functions and symbols, so the line is neither lost nor changed by later mutation
// Guards: faf2961ca9 (#3490) snapshot renderer logger bindings (the snapshot part; the
//   gate-before-merge part has no observable effect and is not claimed)
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRendererLogger, log } from './logger';

type RendererLogEntry = { level: string; source: string; input: unknown[] };

const { forwarded } = vi.hoisted(() => ({ forwarded: [] as RendererLogEntry[] }));

// The host side of the port: capture what the renderer hands to the wire client.
vi.mock('@core/primitives/wire/browser/connection', () => ({
  domainClient: () =>
    Promise.resolve({
      writeRendererLog: (entry: RendererLogEntry) => {
        forwarded.push(entry);
        return Promise.resolve();
      },
    }),
}));

/** Lets the already-resolved client promise deliver the line (microtasks only, no timers). */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

class Point {
  constructor(
    public x: number,
    public y: unknown
  ) {}
  describe(): string {
    return `${this.x}`;
  }
}

/**
 * Values the port cannot clone or the host cannot JSON-encode, plus hostile ones. Each sample builds
 * its own objects, so nothing one sample does to a value reaches another sample or a shrink step.
 */
const exoticArb: fc.Arbitrary<unknown> = fc.oneof(
  fc
    .constantFrom<() => unknown>(
      () => () => 1,
      () => function named() {},
      () => class Klass {},
      () => Symbol('tag'),
      () => Symbol.iterator,
      () => 10n,
      () => -(2n ** 70n),
      () => new Map([['k', () => 1]]),
      () => new Set([Symbol('s')]),
      () => new Date(0),
      () => new Uint8Array([1, 2]),
      () => new WeakMap(),
      () => Promise.resolve(1)
    )
    .map((make) => make()),
  fc.string().map((message) => new Error(message)),
  fc.string().map((message) => new TypeError(message, { cause: Symbol('cause') })),
  fc
    .tuple(
      fc.integer(),
      fc.constantFrom<() => unknown>(
        () => 10n,
        () => Symbol('p'),
        () => () => 0
      )
    )
    .map(([x, y]) => new Point(x, y())),
  fc.constant(null).map(() => {
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    // Lets fast-check print a counterexample holding it (its default printer reads the getter).
    Object.defineProperty(hostile, fc.toStringMethod, { value: () => '{ get boom() { throw } }' });
    return hostile;
  })
);

const { tree } = fc.letrec<{ tree: unknown; node: unknown }>((tie) => ({
  tree: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.anything({ maxDepth: 1, withBigInt: true, withNullPrototype: true, withBoxedValues: true }),
    exoticArb,
    tie('node')
  ),
  node: fc.oneof(
    fc.array(tie('tree'), { maxLength: 3 }),
    fc.dictionary(fc.constantFrom('a', 'b', 'token', 'password', 'msg'), tie('tree'), {
      maxKeys: 3,
    })
  ),
}));

/**
 * A fresh object that holds `value`'s data and a `self` cycle; the generated value is never written
 * to, since fast-check reuses it while shrinking. Plain, null-prototype and class objects are
 * copied (getters copied, not called); built-ins with internal slots (Map, Date, Error, boxed
 * primitives, ...) cannot be, so they sit in a plain holder that carries the cycle.
 */
function withSelfCycle(value: object): object {
  const proto: unknown = Object.getPrototypeOf(value);
  const copyable = proto === Object.prototype || proto === null || proto === Point.prototype;
  const copy = (
    copyable
      ? Object.create(proto as object | null, Object.getOwnPropertyDescriptors(value))
      : { value }
  ) as Record<string, unknown>;
  copy.self = copy;
  return copy;
}

/** Optionally ties the value into a cycle (through an object or an Error's cause). */
const valueArb = fc
  .tuple(tree, fc.constantFrom('none', 'object', 'error'))
  .map(([value, cycle]) => {
    if (cycle === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
      return withSelfCycle(value);
    }
    if (cycle === 'error') {
      const error = new Error('cyclic', { cause: value });
      (error as Error & { again?: unknown }).again = { error };
      return error;
    }
    return value;
  });

const levelArb = fc.constantFrom('warn', 'error') as fc.Arbitrary<'warn' | 'error'>;

/** Keys biased toward an own `__proto__` (which the logger drops) and other prototype names. */
const jsonKeyArb = fc.oneof(
  fc.constantFrom('a', 'b', '__proto__', 'constructor', 'toString', ''),
  fc.string({ maxLength: 4 })
);

const { json: jsonArb } = fc.letrec<{ json: unknown }>((tie) => ({
  json: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.jsonValue({ maxDepth: 2 }),
    fc.array(tie('json'), { maxLength: 3 }),
    fc.dictionary(jsonKeyArb, tie('json'), { maxKeys: 4 })
  ),
}));

const jsonObjectArb = fc.dictionary(jsonKeyArb, jsonArb, { minKeys: 1, maxKeys: 4 });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The expected line: the same JSON tree with every own `__proto__` key left out. */
function withoutProtoKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutProtoKeys);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== '__proto__')
      .map(([key, v]) => [key, withoutProtoKeys(v)])
  );
}

function hasOwnProtoKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasOwnProtoKey);
  if (!isRecord(value)) return false;
  return Object.hasOwn(value, '__proto__') || Object.values(value).some(hasOwnProtoKey);
}

/** A deep copy that keeps an own `__proto__` key as an own field. */
function copyJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyJson);
  if (!isRecord(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    Object.defineProperty(copy, key, {
      value: copyJson(v),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/** The caller keeps using its object: every nested object and array changes after the call. */
function mutateDeep(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) mutateDeep(item);
    value.push('leaked');
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) mutateDeep(item);
    value.lateMutation = 'leaked';
  }
}

beforeEach(() => {
  forwarded.length = 0;
  for (const method of ['debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('renderer logger laws', () => {
  it('for every JS value (cycles, functions, symbols, bigint, errors, class instances, throwing getters), logging never throws and forwards one structured-cloneable, JSON-encodable line', async () => {
    await fc.assert(
      fc.asyncProperty(levelArb, fc.string(), valueArb, async (level, message, value) => {
        forwarded.length = 0;
        expect(() => log[level](message, value)).not.toThrow();
        await flush();
        expect(forwarded).toHaveLength(1);
        const [entry] = forwarded;
        expect(entry.level).toBe(level);
        expect(entry.input).toHaveLength(2);
        expect(() => structuredClone(entry)).not.toThrow();
        expect(() => JSON.stringify(entry)).not.toThrow();
      })
    );
  });

  it('for every logged JSON object, the forwarded line is the object at call time without its own __proto__ keys, whatever the caller mutates afterwards', async () => {
    await fc.assert(
      fc.asyncProperty(jsonObjectArb, async (fields) => {
        forwarded.length = 0;
        const expected = JSON.stringify(withoutProtoKeys(fields));
        // A private copy, so mutating it cannot change values fast-check reuses while shrinking.
        const logged = copyJson(fields);
        log.error('line', logged);
        mutateDeep(logged);
        await flush();
        expect(forwarded).toHaveLength(1);
        const line = forwarded[0].input[1];
        expect(hasOwnProtoKey(line)).toBe(false);
        expect(JSON.stringify(line)).toBe(expected);
      })
    );
  });

  it('for every bindings object and later mutation of it, a renderer logger and its children log the bindings as they were at creation, with call fields winning', async () => {
    const fieldsArb = fc.dictionary(fc.constantFrom('a', 'b', 'c', 'd'), fc.integer(), {
      maxKeys: 3,
    });
    await fc.assert(
      fc.asyncProperty(fieldsArb, fieldsArb, fieldsArb, async (bindings, child, fields) => {
        forwarded.length = 0;
        const ownBindings: Record<string, unknown> = { ...bindings };
        const logger = createRendererLogger(ownBindings);
        const childLogger = logger.child(child);
        ownBindings.late = 'leaked';
        logger.error('parent', fields);
        childLogger.error('child', fields);
        await flush();
        expect(forwarded.map((entry) => entry.input[0])).toEqual(['parent', 'child']);
        const expectFields = (entry: RendererLogEntry, merged: Record<string, unknown>) => {
          if (Object.keys(merged).length === 0) expect(entry.input).toEqual([entry.input[0]]);
          else expect(entry.input[1]).toEqual(merged);
        };
        expectFields(forwarded[0], { ...bindings, ...fields });
        expectFields(forwarded[1], { ...bindings, ...child, ...fields });
      })
    );
  });
});

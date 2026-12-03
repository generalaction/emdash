import { err, ok } from '@emdash/shared';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { z } from 'zod';
import { fallible } from './define';

/**
 * Law of `fallible()` results over JSON transports (the desktop <-> workspace-server stream): for
 * every data schema S (none, a leaf, or a leaf wrapped up to twice in optional, nullable, a union
 * with undefined, an object field or an array), and every value v that S accepts, the
 * result `ok(v)` and every error result `err(e)` still pass the procedure's output schema after a
 * JSON round trip, which drops properties whose value is undefined; a success keeps its data as
 * JSON carried it; and data S rejects is still rejected after the round trip.
 *
 * Not covered: input schemas, and nested fields that accept undefined but are required (JSON
 * cannot carry them; excluded by the generator). A wrong input-schema envelope passes.
 *
 * Guards:
 * - ff962e2571 normalize undefined-accepting fallible data schemas over JSON transports
 *   (fallible({ data: z.void() }) failed output validation on remote hosts)
 */
type Case = { name: string; data: z.ZodTypeAny | undefined; value: fc.Arbitrary<unknown> };

const acceptsUndefined = (schema: z.ZodTypeAny): boolean => schema.safeParse(undefined).success;

/** Leaf schemas with a generator of the values each accepts. */
const leaf: fc.Arbitrary<Case> = fc.constantFrom<Case>(
  { name: 'z.string()', data: z.string(), value: fc.string() },
  { name: 'z.number()', data: z.number(), value: fc.integer() },
  { name: 'z.boolean()', data: z.boolean(), value: fc.boolean() },
  { name: 'z.void()', data: z.void(), value: fc.constant(undefined) },
  { name: 'z.undefined()', data: z.undefined(), value: fc.constant(undefined) }
);

/**
 * Wraps a schema once more: optional, nullable, a union with undefined, an object field or an
 * array element. Fields and elements that accept undefined are made optional or excluded, since
 * JSON cannot carry them (that is a property of nested data, not of the result envelope).
 */
function wrap(inner: Case): fc.Arbitrary<Case> {
  const schema = inner.data!;
  const options: Array<fc.Arbitrary<Case>> = [
    fc.constant({
      name: `${inner.name}.optional()`,
      data: schema.optional(),
      value: fc.option(inner.value, { nil: undefined }),
    }),
    fc.constant({
      name: `${inner.name}.nullable()`,
      data: schema.nullable(),
      value: fc.option(inner.value, { nil: null }),
    }),
    fc.constant({
      name: `z.union([${inner.name}, z.undefined()])`,
      data: z.union([schema, z.undefined()]),
      value: fc.option(inner.value, { nil: undefined }),
    }),
    fc.constant({
      name: `z.object({ a: ${inner.name}${acceptsUndefined(schema) ? '.optional()' : ''} })`,
      data: z.object({ a: acceptsUndefined(schema) ? schema.optional() : schema }),
      value: acceptsUndefined(schema)
        ? fc.record({ a: inner.value }, { requiredKeys: [] })
        : fc.record({ a: inner.value }),
    }),
  ];
  if (!acceptsUndefined(schema)) {
    options.push(
      fc.constant({
        name: `z.array(${inner.name})`,
        data: z.array(schema),
        value: fc.array(inner.value, { maxLength: 3 }),
      })
    );
  }
  return fc.oneof(...options);
}

/** No data schema, a leaf, or a leaf wrapped once or twice. */
const cases: fc.Arbitrary<Case> = fc.oneof(
  fc.constant<Case>({ name: 'no data', data: undefined, value: fc.constant(undefined) }),
  leaf,
  leaf.chain(wrap),
  leaf.chain(wrap).chain(wrap)
);

const errorSchema = z.object({ type: z.literal('failed'), message: z.string() });
const roundTrip = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

describe('fallible() over JSON transports', () => {
  it('accepts every valid result after a JSON round trip', () => {
    fc.assert(
      fc.property(
        cases.chain((entry) => fc.tuple(fc.constant(entry), entry.value, fc.string())),
        ([entry, value, message]) => {
          const def = entry.data
            ? fallible({ input: z.void(), data: entry.data, error: errorSchema })
            : fallible({ input: z.void(), error: errorSchema });
          const output = (def as unknown as { output: z.ZodTypeAny }).output;
          if (!(entry.data ?? z.void()).safeParse(value).success) return;
          const success = output.safeParse(roundTrip(ok(value)));
          if (!success.success) {
            throw new Error(`${entry.name}: ok(${JSON.stringify(value)}) rejected after JSON`);
          }
          const expected = value === undefined ? undefined : roundTrip(value);
          const got = (success.data as { data?: unknown }).data;
          if (JSON.stringify(got) !== JSON.stringify(expected)) {
            throw new Error(`${entry.name}: data ${JSON.stringify(got)} instead of the value`);
          }
          const failure = output.safeParse(roundTrip(err({ type: 'failed', message })));
          if (!failure.success) throw new Error(`${entry.name}: an error result was rejected`);
          // ...and it still rejects what S rejects: data of the wrong shape after the round trip.
          const wrong = { sentinel: [message] };
          const schema = entry.data ?? z.void();
          if (!schema.safeParse(wrong).success && output.safeParse(roundTrip(ok(wrong))).success) {
            throw new Error(
              `${entry.name}: ok(${JSON.stringify(wrong)}) accepted though S rejects it`
            );
          }
        }
      )
    );
  });
});

import { REDACTED, isSecret } from '../secret';
import { normalizePaths } from './prepare';
import { isCredentialField } from './redact';

const MAX_NODES = 4096;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_CHARS = 64 * 1024;
const OVER_BUDGET = Symbol('log redaction budget exhausted');

type Fields = Record<string, unknown>;
type Visit = { value: unknown; target: Fields; key: string; arrayElement?: boolean };

/**
 * Prepare a snapshot for logging. If the node budget is exhausted, the destination's
 * existing text scan handles the original value. Other failures propagate to the caller,
 * which withholds the line.
 */
export function redactFields(input: unknown): unknown {
  let remaining = MAX_NODES;
  let jsonChars = MAX_JSON_CHARS;

  function walk(value: unknown, jsonDepth: number): { value: unknown; changed: boolean } {
    const result: Fields = {};
    const pending: Visit[] = [{ value, target: result, key: 'value' }];
    const seen = new WeakSet<object>();
    let changed = false;

    while (pending.length) {
      if (--remaining < 0) throw OVER_BUDGET;
      const visit = pending.pop()!;
      const { value, target, key, arrayElement } = visit;
      target[key] = value;

      if (typeof value === 'string') {
        const prepared = redactJson(value, jsonDepth);
        changed ||= prepared !== value;
        target[key] = prepared;
      } else if (isSecret(value)) {
        target[key] = REDACTED;
        changed = true;
      } else if (value && typeof value === 'object') {
        const array = Array.isArray(value);
        const prototype: unknown = Object.getPrototypeOf(value);
        const error = value instanceof Error;
        if (!array && !error && prototype !== Object.prototype && prototype !== null) continue;

        if (seen.has(value)) {
          target[key] = '[Circular]';
          changed = true;
          continue;
        }
        seen.add(value);

        const source: Fields = error
          ? {
              name: value.name,
              message: value.message,
              stack: value.stack ? normalizePaths(value.stack) : undefined,
              ...(value.cause ? { cause: value.cause } : {}),
            }
          : (value as Fields);
        if (array && value.length > remaining) throw OVER_BUDGET;
        const keys = Object.keys(source);
        if (keys.length + pending.length > remaining) throw OVER_BUDGET;

        const copy = (array ? new Array(value.length) : Object.create(null)) as Fields;
        target[key] = copy;
        const name =
          arrayElement && !array ? Object.getOwnPropertyDescriptor(source, 'name') : null;
        const credentialPair =
          name?.enumerable && typeof name.value === 'string' && isCredentialField(name.value);

        const children: Visit[] = [];
        for (const childKey of keys) {
          if (array && (!/^(?:0|[1-9]\d*)$/.test(childKey) || Number(childKey) >= value.length)) {
            remaining--;
            continue;
          }
          if (isCredentialField(childKey) || (credentialPair && childKey === 'value')) {
            remaining--;
            copy[childKey] = REDACTED;
            changed = true;
            continue;
          }

          const descriptor = Object.getOwnPropertyDescriptor(source, childKey);
          if (!descriptor || !('value' in descriptor)) throw new Error('Log field is an accessor');
          // Reserve the key now to preserve property order while visiting children.
          copy[childKey] = undefined;
          if (childKey === 'toJSON' && typeof descriptor.value === 'function') {
            remaining--;
            continue;
          }
          children.push({
            value: descriptor.value,
            target: copy,
            key: childKey,
            arrayElement: array,
          });
        }
        // The stack visits siblings in source order.
        pending.push(...children.reverse());
      }
    }
    return { value: result.value, changed };
  }

  function redactJson(value: string, depth: number): string {
    if (depth >= MAX_JSON_DEPTH || value.length > jsonChars || !/^\s*[[{"]/.test(value))
      return value;

    jsonChars -= value.length;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      if (error instanceof SyntaxError) return value;
      throw error;
    }

    const redacted = walk(parsed, depth + 1);
    return redacted.changed ? JSON.stringify(redacted.value) : value;
  }

  try {
    return walk(input, 0).value;
  } catch (error) {
    if (error === OVER_BUDGET) return input;
    throw error;
  }
}

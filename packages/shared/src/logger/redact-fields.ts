import { REDACTED, isSecret } from '../secret';
import { normalizePaths, prepareFields } from './prepare';
import { credentialField, credentialHeaderName } from './redact';

// Deliberate bounds: past MAX_NODES the value is prepared as before this walk (`prepareFields`)
// and the destination's text scan is the net; JSON nested deeper than MAX_JSON_DEPTH is left to
// the text scan. A JSON string with a redacted field is re-serialized, so its numbers and
// whitespace may change form; one with nothing redacted is kept verbatim.
const MAX_NODES = 4096;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_CHARS = 64 * 1024;
const OVER_BUDGET = Symbol('log redaction budget exhausted');

export const FIELDS_WITHHELD = '[REDACTED: log fields withheld because redaction failed]';

type Fields = Record<string, unknown>;
type Ancestors = { value: object; parent: Ancestors } | undefined;
type Visit = {
  value: unknown;
  target: Fields;
  key: string;
  ancestors: Ancestors;
  arrayElement?: boolean;
};

/** Defines `__proto__` rather than assigning it, so it stays an ordinary field. */
function setField(target: Fields, key: string, value: unknown): void {
  if (key !== '__proto__') target[key] = value;
  else
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
}

function isAncestor(value: object, ancestors: Ancestors): boolean {
  for (let node = ancestors; node; node = node.parent) if (node.value === value) return true;
  return false;
}

/**
 * Prepare a snapshot for logging: what `prepareFields` writes, with credential fields replaced.
 * Header pairs (`{ name, value }`) are matched in arrays; `[name, value]` tuples are not.
 * Failures other than the node budget propagate to the caller, which withholds the fields.
 */
export function redactFields(input: unknown): unknown {
  let remaining = MAX_NODES;
  let jsonChars = MAX_JSON_CHARS;

  function walk(value: unknown, jsonDepth: number): { value: unknown; changed: boolean } {
    const result: Fields = {};
    const pending: Visit[] = [{ value, target: result, key: 'value', ancestors: undefined }];
    let changed = false;

    while (pending.length) {
      if (--remaining < 0) throw OVER_BUDGET;
      const { value, target, key, ancestors, arrayElement } = pending.pop()!;
      setField(target, key, value);
      if (typeof value === 'string') {
        const prepared = redactJson(value, jsonDepth);
        changed ||= prepared !== value;
        setField(target, key, prepared);
        continue;
      }
      if (!value || typeof value !== 'object') continue;
      const secret = isSecret(value);
      // Only an ancestor is a cycle; a value shared by two branches is written in both.
      if (secret || isAncestor(value, ancestors)) {
        setField(target, key, secret ? REDACTED : '[Circular]');
        changed = true;
        continue;
      }

      // As in `prepareFields`: an Error keeps name, message, stack and cause; any other object
      // (class instance, URL, Date, Buffer) keeps only its own enumerable fields.
      const source: Fields =
        value instanceof Error
          ? {
              name: value.name,
              message: value.message,
              stack: value.stack ? normalizePaths(value.stack) : undefined,
              ...(value.cause ? { cause: value.cause } : {}),
            }
          : (value as Fields);
      const array = Array.isArray(value);
      // An array (sparse or not) or a typed array counts by its length before anything is allocated.
      const length =
        array || ArrayBuffer.isView(value) ? Number(Reflect.get(value, 'length')) || 0 : 0;
      if (length + pending.length > remaining) throw OVER_BUDGET;
      const keys = array ? Array.from({ length }, (_, i) => String(i)) : Object.keys(source);
      if (keys.length + pending.length > remaining) throw OVER_BUDGET;

      const copy = (array ? new Array(length) : {}) as Fields;
      setField(target, key, copy);
      const name = arrayElement && !array ? Object.getOwnPropertyDescriptor(source, 'name') : null;
      // A pair's name is a header name: the text scan's header family counts too (`X-Vendor-Auth`).
      const credentialPair =
        name?.enumerable &&
        typeof name.value === 'string' &&
        (credentialField(name.value) || credentialHeaderName(name.value));
      const inner = { value, parent: ancestors };

      const children: Visit[] = [];
      for (const childKey of keys) {
        // Main dropped an own `__proto__` (assigning it replaced the copy's prototype).
        if (childKey === '__proto__' && jsonDepth === 0) continue;
        const credential =
          credentialPair && childKey === 'value' ? 'credential' : credentialField(childKey);
        // A credential getter never runs; any other getter runs as it did on main.
        const accessor =
          credential && !('value' in (Object.getOwnPropertyDescriptor(source, childKey) ?? {}));
        let child: unknown;
        try {
          child = accessor ? REDACTED : source[childKey];
        } catch {
          child = '[Unreadable]';
        }
        // An own `toJSON` would run after redaction and write what it returns, so it is dropped and
        // the object's own fields are written instead. Main honoured it (and leaked); this is intended.
        if (childKey === 'toJSON' && typeof child === 'function') continue;
        const keep =
          child === null ||
          child === undefined ||
          typeof child === 'boolean' ||
          (credential === 'container' &&
            typeof child === 'object' &&
            [Object.prototype, null].includes(Object.getPrototypeOf(child)));
        if (credential && !keep) {
          remaining--;
          setField(copy, childKey, REDACTED);
          changed = true;
          continue;
        }
        // Reserve the key now to preserve property order while visiting children.
        setField(copy, childKey, undefined);
        children.push({
          value: child,
          target: copy,
          key: childKey,
          ancestors: inner,
          arrayElement: array,
        });
      }
      // The stack visits siblings in source order.
      pending.push(...children.reverse());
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
    if (error === OVER_BUDGET) return prepareFields(input);
    throw error;
  }
}

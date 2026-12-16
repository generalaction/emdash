/**
 * Structural preparation of log fields before serialization.
 * - Replaces Secret<T> instances with "[REDACTED]" regardless of nesting depth.
 * - Normalizes Error objects into plain objects (name, message, normalized stack).
 * - Handles circular references.
 * Dependency-free; safe in both browser and Node.
 */

import { REDACTED, isSecret } from '../secret';

const HOME_DIR_PATTERNS: Array<[RegExp, string]> = [
  [/\/Users\/[^/\s]+/g, '/Users/~'],
  [/\/home\/[^/\s]+/g, '/home/~'],
  [/([A-Z]:\\Users\\)[^\\\s]+/gi, '$1~'],
];

/** Rewrite home-directory paths to a fixed placeholder. Not a secret regex — purely deterministic. */
export function normalizePaths(s: string): string {
  return HOME_DIR_PATTERNS.reduce(
    (result, [pattern, replacement]) => result.replace(pattern, replacement),
    s
  );
}

const MAX_NODES = 4096;
const TRUNCATED = '[Truncated]';

type Budget = { remaining: number };

function serializeErrorWithBudget(
  e: Error,
  seen: WeakSet<object>,
  budget: Budget
): Record<string, unknown> {
  // An error reachable from its own cause chain would otherwise recurse until the stack overflows.
  seen.add(e);
  try {
    return {
      name: e.name,
      message: e.message,
      stack: e.stack ? normalizePaths(e.stack) : undefined,
      ...(e.cause ? { cause: prepareValue(e.cause, seen, budget) } : {}),
    };
  } finally {
    seen.delete(e);
  }
}

export function serializeError(e: Error, seen = new WeakSet<object>()): Record<string, unknown> {
  return serializeErrorWithBudget(e, seen, { remaining: MAX_NODES });
}

function prepareValue(value: unknown, seen: WeakSet<object>, budget: Budget): unknown {
  if (isSecret(value)) return REDACTED;
  if (budget.remaining <= 0) return TRUNCATED;
  budget.remaining -= 1;
  if (value instanceof Error) {
    return seen.has(value) ? '[Circular]' : serializeErrorWithBudget(value, seen, budget);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
      const out: unknown[] = [];
      for (const item of value) {
        if (budget.remaining <= 0) {
          out.push(isSecret(item) ? REDACTED : TRUNCATED);
          break;
        }
        out.push(prepareValue(item, seen, budget));
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (budget.remaining <= 0) {
          out[k] = isSecret(v) ? REDACTED : TRUNCATED;
          break;
        }
        out[k] = prepareValue(v, seen, budget);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

/**
 * Deep-prepare a value for structured logging:
 *   - Secret<T>  → "[REDACTED]"
 *   - Error      → serialized plain object with normalized stack
 *   - object     → recurse, detecting cycles
 *   - array      → recurse each element
 *   - primitives → pass through
 */
export function prepareFields(value: unknown, seen = new WeakSet<object>()): unknown {
  return prepareValue(value, seen, { remaining: MAX_NODES });
}

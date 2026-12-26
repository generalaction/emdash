import { log } from '@emdash/shared/logger';
import z from 'zod';

export function parseJsonObject(raw: string): Record<string, unknown> {
  // A leading byte order mark is not part of the JSON.
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

export function compactUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const child = compactUndefined(value as Record<string, unknown>);
      if (Object.keys(child).length > 0) next[key] = child;
      continue;
    }
    next[key] = value;
  }
  return next as Partial<T>;
}

/**
 * Why a stored row could not be read, safe to log. Never the parser's own message: it quotes the
 * row, which can hold secrets.
 */
function unreadableReason(error: unknown): { reason: string; fields?: string[] } {
  if (error instanceof z.ZodError) {
    // Only top-level names, which come from the schema. Deeper ones can come from the row.
    const fields = new Set(error.issues.map((issue) => String(issue.path[0] ?? '')));
    return { reason: 'invalid-fields', fields: [...fields] };
  }
  return { reason: error instanceof SyntaxError ? 'invalid-json' : 'unknown' };
}

export function readJson<T>(raw: string, schema: { parse(value: unknown): T }, source: string): T {
  try {
    return schema.parse(parseJsonObject(raw));
  } catch (error) {
    log.warn(`Failed to parse ${source}, using empty settings`, {
      length: raw.length,
      ...unreadableReason(error),
    });
    return schema.parse({});
  }
}

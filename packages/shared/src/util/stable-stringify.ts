export function stableStringify(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown, key = ''): unknown {
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    const serialized = (value as { toJSON: (k: string) => unknown }).toJSON(key);
    if (serialized !== value) return sortJson(serialized, key);
  }
  if (Array.isArray(value)) return value.map((item, i) => sortJson(item, String(i)));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, sortJson(value[k], k)])
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

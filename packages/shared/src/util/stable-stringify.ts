export function stableStringify(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown, key = ''): unknown {
  let current = value;
  if (
    typeof current === 'object' &&
    current !== null &&
    typeof (current as { toJSON?: unknown }).toJSON === 'function'
  ) {
    current = (current as { toJSON: (k: string) => unknown }).toJSON(key);
  }
  if (Array.isArray(current)) return current.map((item, i) => sortJson(item, String(i)));
  if (!isRecord(current)) return current;
  return Object.fromEntries(
    Object.keys(current)
      .sort()
      .map((k) => [k, sortJson(current[k], k)])
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

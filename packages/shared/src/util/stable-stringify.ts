export function stableStringify(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown, key = ''): unknown {
  let current = value;
  if (typeof current === 'object' && current !== null) {
    const toJSON = (current as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      current = (toJSON as (this: unknown, k: string) => unknown).call(current, key);
    }
  }
  if (Array.isArray(current)) return current.map((item, i) => sortJson(item, String(i)));
  if (!isRecord(current)) return current;
  const entries: [string, unknown][] = [];
  for (const k of Object.keys(current).sort()) {
    const sorted = sortJson(current[k], k);
    if (sorted === undefined || typeof sorted === 'function' || typeof sorted === 'symbol') {
      continue;
    }
    entries.push([k, sorted]);
  }
  return Object.fromEntries(entries);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

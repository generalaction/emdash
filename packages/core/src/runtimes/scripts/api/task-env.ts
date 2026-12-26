/** `EMDASH_TASK_NAME` form of a branch, folder or task name; empty when nothing usable is left. */
export function scriptTaskSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * The `EMDASH_PORT` of a workspace, from its path. Lifecycle scripts and the desktop's task
 * sessions share it, and users' scripts rely on the value, so the hash must never change.
 */
export function basePortFor(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash << 5) - hash + seed.charCodeAt(i);
    hash |= 0;
  }
  return 50000 + (Math.abs(hash) % 1000) * 10;
}

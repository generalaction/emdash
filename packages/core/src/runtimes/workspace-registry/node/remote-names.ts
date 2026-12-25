import type { BoundExec } from '#services/exec/api';
import { isLeadingDashRef } from '../api/schemas';

/**
 * The repository's configured remotes that git can take as a plain argument. A name that
 * starts with "-" is left out, so it is never passed to git.
 */
export async function listRemoteNames(exec: BoundExec): Promise<string[]> {
  const { stdout } = await exec.exec(['remote']);
  return stdout
    .split('\n')
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && !isLeadingDashRef(name));
}

/** Interprets a ref as remote/branch only when its first segment is a configured remote. */
export async function parseRemoteRef(
  exec: BoundExec,
  baseRef: string
): Promise<{ remote: string; branch: string } | null> {
  const separator = baseRef.indexOf('/');
  if (separator <= 0 || separator === baseRef.length - 1) return null;
  const remote = baseRef.slice(0, separator);
  const branch = baseRef.slice(separator + 1);
  const remotes = await listRemoteNames(exec);
  return remotes.includes(remote) ? { remote, branch } : null;
}

export function branchNameForRef(
  baseRef: string | undefined,
  remotes: readonly string[]
): string | undefined {
  if (!baseRef) return undefined;
  const separator = baseRef.indexOf('/');
  if (separator <= 0 || !remotes.includes(baseRef.slice(0, separator))) return baseRef;
  return baseRef.slice(separator + 1);
}

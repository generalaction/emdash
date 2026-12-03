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

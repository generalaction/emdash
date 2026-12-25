/**
 * Whether a workspace's recorded branch is the local branch `selected`. Legacy rows may
 * include the remote name ("origin/main"); only a known remote is dropped, because a slash
 * is also part of ordinary branch names ("feature/login" is not "login").
 */
export function isSameBranch(
  recorded: string,
  selected: string,
  remoteNames: readonly string[]
): boolean {
  return (
    recorded === selected || remoteNames.some((remote) => recorded === `${remote}/${selected}`)
  );
}

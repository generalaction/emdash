import { hostRefKey, type HostRef } from '@emdash/core/primitives/host/api';
import { nativePathIdentityKey } from '@emdash/core/primitives/path/api';

/** Canonical path identity on a host; display and execution continue using the original string. */
export function hostWorkspacePathIdentityKey(host: HostRef, path: string): string {
  return `${hostRefKey(host)}\0${nativePathIdentityKey(path)}`;
}

export function storedWorkspacePathIdentityKey(
  location: 'local' | 'remote',
  sshConnectionId: string | null,
  path: string
): string {
  const hostKey = location === 'local' ? 'local' : `remote:${sshConnectionId ?? ''}`;
  return `${hostKey}\0${nativePathIdentityKey(path)}`;
}

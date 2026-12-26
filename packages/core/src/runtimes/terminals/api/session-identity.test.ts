import { describe, expect, it } from 'vitest';
import { hostRef, LOCAL_HOST_REF, type HostRef } from '#primitives/host/api';
import { hostFileRef, parseAbsolute } from '#primitives/path/api';
import { terminalSessionIdentity } from './session-identity';

function identityOn(host: HostRef, path: string): string {
  const parsed = parseAbsolute(path, { profile: { style: 'posix' } });
  if (!parsed.success) throw new Error(parsed.error.message);
  return terminalSessionIdentity({
    workspace: hostFileRef(host, parsed.data),
    id: 'project-1:task-1:terminal-1',
  });
}

describe('terminalSessionIdentity', () => {
  // These strings are stored on tmux sessions that outlive the app version that wrote them.
  it('is qualified by the host and the workspace path', () => {
    expect(identityOn(LOCAL_HOST_REF, '/repo/task')).toBe(
      'v1\0local:local\0posix:/repo/task:project-1:task-1:terminal-1'
    );
    expect(identityOn(hostRef('remote', 'conn1'), '/repo/task')).toBe(
      'v1\0remote:conn1\0posix:/repo/task:project-1:task-1:terminal-1'
    );
  });

  it('differs between worktrees of the same project', () => {
    expect(identityOn(LOCAL_HOST_REF, '/repo/task')).not.toBe(
      identityOn(LOCAL_HOST_REF, '/repo/other')
    );
  });
});

import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import { describe, expect, it, vi } from 'vitest';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import {
  activateWorkspaceParticipants,
  createWorkspaceLifecycleParticipants,
  deactivateWorkspaceParticipants,
} from './lifecycle-participants';
import type { WorkspaceIdentity } from './workspace-identity-service';

// f3ef7588f0: file-search roots defaulted to the local host, so activating or
// deactivating an SSH workspace acquired/released a local root for a remote path.
describe('createWorkspaceLifecycleParticipants', () => {
  function setup() {
    const dependencies = {
      acquireFileSearchRoot: vi.fn(),
      releaseFileSearchRoot: vi.fn(),
      stopPreviewServers: vi.fn(),
    };
    return { dependencies, participants: createWorkspaceLifecycleParticipants(dependencies) };
  }

  function identity(host: HostRef): WorkspaceIdentity {
    return { workspaceId: 'workspace-1', projectId: 'project-1', host, path: '/repo/wt' };
  }

  it.each([
    ['local', LOCAL_HOST_REF, undefined],
    ['ssh', hostRef('remote', 'ssh-1'), 'ssh-1'],
  ] as const)(
    "acquires and releases the file-search root on the workspace's own host (%s)",
    async (_label, host, connectionId) => {
      const { dependencies, participants } = setup();
      const expectedPath = hostFileRefFromNativePath('/repo/wt', connectionId).path;

      await activateWorkspaceParticipants(participants, identity(host));
      expect(dependencies.acquireFileSearchRoot).toHaveBeenCalledExactlyOnceWith(
        expectedPath,
        host
      );

      await deactivateWorkspaceParticipants(participants, identity(host));
      expect(dependencies.releaseFileSearchRoot).toHaveBeenCalledExactlyOnceWith(
        expectedPath,
        host
      );
      expect(dependencies.stopPreviewServers).toHaveBeenCalledWith('project-1', 'workspace-1');
    }
  );
});

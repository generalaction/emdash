import { formatHostRef, hostRef } from '@emdash/core/primitives/host/api';
import { describe, expect, it, vi } from 'vitest';
import {
  killLifecycleAcpSessions,
  killLifecycleTerminalSessions,
  type LifecycleSessionScope,
  type LifecycleSessionTargets,
  type SessionCleanupDependencies,
} from './session-cleanup';

const operation: LifecycleSessionScope = {
  hostRef: formatHostRef(hostRef('remote', 'conn1')),
  taskId: 'task-1',
  projectId: 'project-1',
};

const targets: LifecycleSessionTargets = {
  acpConversationIds: ['conversation-1'],
  tuiConversationIds: ['conversation-2'],
  terminalSessionIds: ['terminal-1'],
  tmuxSessionIdentities: [],
};

describe('session cleanup runtime routing', () => {
  it('routes SSH task kills to the operation host', async () => {
    const remoteAcpTerminate = vi.fn(async () => ({ success: true as const }));
    const remoteTuiDelete = vi.fn(async () => ({ success: true as const }));
    const remoteTerminalKill = vi.fn(async () => ({ success: true as const }));
    const getAcpRuntimeClient = vi.fn(async (host: ReturnType<typeof hostRef>) => {
      expect(host).toEqual(hostRef('remote', 'conn1'));
      return { terminate: remoteAcpTerminate } as never;
    });
    const getTuiAgentsRuntimeClient = vi.fn(async (host: ReturnType<typeof hostRef>) => {
      expect(host).toEqual(hostRef('remote', 'conn1'));
      return { delete: remoteTuiDelete } as never;
    });
    const getTerminalsRuntimeClient = vi.fn(async (host: ReturnType<typeof hostRef>) => {
      expect(host).toEqual(hostRef('remote', 'conn1'));
      return { kill: remoteTerminalKill } as never;
    });
    const dependencies = {
      getAcpRuntimeClient,
      getTuiAgentsRuntimeClient,
      getTerminalsRuntimeClient,
      getProjectTerminals: () => undefined,
    } as unknown as SessionCleanupDependencies;

    await killLifecycleAcpSessions(dependencies, {} as never, operation, targets);
    await killLifecycleTerminalSessions(
      dependencies,
      {} as never,
      operation,
      { workspacePath: '/workspace/task' },
      targets
    );

    expect(getAcpRuntimeClient).toHaveBeenCalledWith(hostRef('remote', 'conn1'));
    expect(getTuiAgentsRuntimeClient).toHaveBeenCalledWith(hostRef('remote', 'conn1'));
    expect(getTerminalsRuntimeClient).toHaveBeenCalledWith(hostRef('remote', 'conn1'));
    expect(remoteAcpTerminate).toHaveBeenCalledWith({ conversationId: 'conversation-1' });
    expect(remoteTuiDelete).toHaveBeenCalledWith({ conversationId: 'conversation-2' });
    expect(remoteTerminalKill).toHaveBeenCalledOnce();
  });
});

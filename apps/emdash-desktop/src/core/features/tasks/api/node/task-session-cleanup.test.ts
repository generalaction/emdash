import { hostRef } from '@emdash/core/primitives/host/api';
import {
  runtimeHostUnavailable,
  runtimeResolveErrorAsError,
} from '@emdash/core/services/runtime-broker/api';
import { describe, expect, it, vi } from 'vitest';
import {
  killTaskSessions,
  type TaskSessionCleanup,
  type TaskSessionTargets,
} from './task-session-cleanup';

const remote = hostRef('remote', 'conn1');
const task = { id: 'task-1', projectId: 'project-1' };
const targets: TaskSessionTargets = {
  acpConversationIds: ['acp-1'],
  tuiConversationIds: ['tui-1'],
  terminalSessionIds: ['terminal-1'],
  tmuxSessionIdentities: ['project-1:task-1:terminal-1'],
};
const unreachable = () =>
  runtimeResolveErrorAsError(runtimeHostUnavailable(remote, 'offline', 'SSH host is offline'));

function cleanup(overrides: Partial<TaskSessionCleanup> = {}) {
  const sessionCleanup = {
    resolve: vi.fn(async () => targets),
    killAcp: vi.fn(async () => {}),
    killTerminals: vi.fn(async () => {}),
    ...overrides,
  };
  const kill = () =>
    killTaskSessions({ db: undefined as never, sessionCleanup }, task, remote, '/workspace/task');
  return { sessionCleanup, kill };
}

describe('killTaskSessions', () => {
  it('ends the ACP sessions, then the terminals and tmux sessions', async () => {
    const { sessionCleanup, kill } = cleanup();

    await kill();

    expect(sessionCleanup.killAcp).toHaveBeenCalledOnce();
    expect(sessionCleanup.killTerminals).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ taskId: 'task-1' }),
      { workspacePath: '/workspace/task' },
      targets
    );
  });

  it('ends the terminals and tmux sessions when an ACP session does not end', async () => {
    const { sessionCleanup, kill } = cleanup({
      killAcp: vi.fn(async () => {
        throw new Error('ACP conversation acp-1: agent did not stop');
      }),
    });

    await expect(kill()).resolves.toBeUndefined();

    expect(sessionCleanup.killTerminals).toHaveBeenCalledOnce();
  });

  it('asks nothing more of a host that cannot be reached', async () => {
    const { sessionCleanup, kill } = cleanup({
      killAcp: vi.fn(async () => {
        throw unreachable();
      }),
    });

    await expect(kill()).resolves.toBeUndefined();

    expect(sessionCleanup.killTerminals).not.toHaveBeenCalled();
  });

  it.each([
    ['cannot be reached', unreachable],
    ['does not end', () => new Error('terminal terminal-1: shell is busy')],
  ])('lets deletion continue when a terminal session %s', async (_name, failure) => {
    const { kill } = cleanup({
      killTerminals: vi.fn(async () => {
        throw failure();
      }),
    });

    await expect(kill()).resolves.toBeUndefined();
  });
});

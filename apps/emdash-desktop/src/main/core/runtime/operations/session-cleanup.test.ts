import {
  formatHostRef,
  hostRef,
  LOCAL_HOST_REF,
  type HostRef,
} from '@emdash/core/primitives/host/api';
import {
  isRuntimeResolveError,
  runtimeHostUnavailable,
  type RuntimeBroker,
} from '@emdash/core/services/runtime-broker/api';
import { WireError } from '@emdash/wire/rpc';
import { describe, expect, it, vi } from 'vitest';
import {
  createLifecycleSessionCleanup,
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
    const remoteKillTmux = vi.fn(async () => ({ success: true as const }));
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
      return { kill: remoteTerminalKill, killTmuxSessions: remoteKillTmux } as never;
    });
    const dependencies = {
      getAcpRuntimeClient,
      getTuiAgentsRuntimeClient,
      getTerminalsRuntimeClient,
    } as unknown as SessionCleanupDependencies;

    await killLifecycleAcpSessions(dependencies, operation, targets);
    await killLifecycleTerminalSessions(
      dependencies,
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
    expect(remoteKillTmux).toHaveBeenCalledOnce();
  });
});

const ok = { success: true as const, data: undefined };
const refused = (message: string) => ({
  success: false as const,
  error: { type: 'runtime-error', message },
});
const everything: LifecycleSessionTargets = {
  acpConversationIds: ['acp-1', 'acp-2'],
  tuiConversationIds: ['tui-1', 'tui-2'],
  terminalSessionIds: ['terminal-1', 'terminal-2'],
  tmuxSessionIdentities: ['project-1:task-1:terminal-1', 'project-1:task-1:tui-1'],
};
const context = { workspacePath: '/workspace/task' };

type Answers = {
  terminate?: (conversationId: string) => unknown;
  deleteTui?: (conversationId: string) => unknown;
  kill?: (sessionId: string) => unknown;
  killTmuxSessions?: () => unknown;
};

/** The runtime clients of one host; they write down each call and answer as told. */
function recordingHost(answers: Answers = {}) {
  const calls: string[] = [];
  const answer = async (call: string, respond: (() => unknown) | undefined) => {
    calls.push(call);
    return (await respond?.()) ?? ok;
  };
  const clients = {
    acp: {
      terminate: ({ conversationId }: { conversationId: string }) =>
        answer(`acp:${conversationId}`, () => answers.terminate?.(conversationId)),
    },
    tuiAgents: {
      delete: ({ conversationId }: { conversationId: string }) =>
        answer(`tui:${conversationId}`, () => answers.deleteTui?.(conversationId)),
    },
    terminals: {
      kill: ({ key }: { key: { id: string } }) =>
        answer(`terminal:${key.id}`, () => answers.kill?.(key.id)),
      killTmuxSessions: ({ sessionIdentities }: { sessionIdentities: string[] }) =>
        answer(`tmux:${sessionIdentities.join(',')}`, answers.killTmuxSessions),
    },
  };
  const dependencies = {
    getAcpRuntimeClient: async () => clients.acp,
    getTuiAgentsRuntimeClient: async () => clients.tuiAgents,
    getTerminalsRuntimeClient: async () => clients.terminals,
  } as unknown as SessionCleanupDependencies;
  const client = vi.fn(async (_host: HostRef) => ({ success: true as const, data: clients }));
  const runtimes = { client } as unknown as Pick<RuntimeBroker, 'client'>;
  return { calls, dependencies, runtimes, client };
}

const allCalls = [
  'acp:acp-1',
  'acp:acp-2',
  'tui:tui-1',
  'tui:tui-2',
  'terminal:terminal-1',
  'terminal:terminal-2',
  `tmux:${[
    'project-1:task-1:terminal-1',
    'project-1:task-1:tui-1',
    'v1\0remote:conn1\0posix:/workspace/task:terminal-1',
    'v1\0remote:conn1\0posix:/workspace/task:terminal-2',
  ].join(',')}`,
];

describe('session cleanup on a host that answers', () => {
  it('asks every ACP session to end when one refuses', async () => {
    const host = recordingHost({
      terminate: (id) => (id === 'acp-1' ? refused('agent did not stop') : ok),
    });

    await expect(
      killLifecycleAcpSessions(host.dependencies, operation, everything)
    ).rejects.toThrow('ACP conversation acp-1: agent did not stop');

    expect(host.calls).toEqual(['acp:acp-1', 'acp:acp-2']);
  });

  it('ends the remaining sessions and the tmux sessions when a session refuses', async () => {
    const host = recordingHost({
      deleteTui: (id) => (id === 'tui-1' ? refused('agent is busy') : ok),
      kill: (id) => (id === 'terminal-1' ? refused('shell is busy') : ok),
    });

    const killing = killLifecycleTerminalSessions(
      host.dependencies,
      operation,
      context,
      everything
    );

    await expect(killing).rejects.toThrow(
      'TUI conversation tui-1: agent is busy; terminal terminal-1: shell is busy'
    );
    expect(host.calls).toEqual(allCalls.slice(2));
  });

  it('keeps asking after a call fails inside the runtime', async () => {
    const host = recordingHost({
      kill: (id) => {
        if (id === 'terminal-1') throw new WireError('HANDLER_ERROR', 'tmux did not answer');
        return ok;
      },
    });

    const killing = killLifecycleTerminalSessions(
      host.dependencies,
      operation,
      context,
      everything
    );

    await expect(killing).rejects.toThrow('terminal terminal-1: tmux did not answer');
    expect(host.calls).toEqual(allCalls.slice(2));
  });

  it('counts a session the host does not know as ended', async () => {
    const missing = { success: false as const, error: { type: 'not-found', message: 'gone' } };
    const host = recordingHost({
      terminate: () => missing,
      deleteTui: () => missing,
      kill: () => missing,
    });

    await killLifecycleAcpSessions(host.dependencies, operation, everything);
    await killLifecycleTerminalSessions(host.dependencies, operation, context, everything);

    expect(host.calls).toEqual(allCalls);
  });

  it.each([
    ['timed out', new WireError('TIMEOUT', 'Wire call timed out')],
    ['lost its connection', new WireError('DISCONNECTED', 'Wire transport disconnected')],
  ])('does not ask a runtime again once a call to it %s', async (_name, failure) => {
    const host = recordingHost({
      kill: () => {
        throw failure;
      },
    });

    const killing = killLifecycleTerminalSessions(
      host.dependencies,
      operation,
      context,
      everything
    );

    await expect(killing).rejects.toThrow(`terminal terminal-1: ${failure.message}`);
    expect(host.calls).toEqual(['tui:tui-1', 'tui:tui-2', 'terminal:terminal-1']);
  });

  it('asks the terminals runtime after the TUI runtime lost its connection', async () => {
    const host = recordingHost({
      deleteTui: () => {
        throw new WireError('DISCONNECTED', 'Wire transport disconnected');
      },
    });

    const killing = killLifecycleTerminalSessions(
      host.dependencies,
      operation,
      context,
      everything
    );

    await expect(killing).rejects.not.toSatisfy(isRuntimeResolveError);
    expect(host.calls).toEqual(['tui:tui-1', ...allCalls.slice(4)]);
  });

  it('reports a host whose client cannot be resolved as unreachable', async () => {
    const dependencies = {
      getAcpRuntimeClient: async () => {
        throw new Error('SSH host is offline');
      },
    } as unknown as SessionCleanupDependencies;

    const killing = killLifecycleAcpSessions(dependencies, operation, everything);

    await expect(killing).rejects.toSatisfy(isRuntimeResolveError);
    await expect(killing).rejects.toThrow('SSH host is offline');
  });
});

describe('tmux sessions of terminals the runtime has not started', () => {
  const legacy = 'project-1:task-1:terminal-1';
  const agent = 'project-1:task-1:tui-1';
  const terminalTargets: LifecycleSessionTargets = {
    acpConversationIds: [],
    tuiConversationIds: [],
    terminalSessionIds: [legacy],
    tmuxSessionIdentities: [legacy, agent],
  };

  async function killTmuxInput(hostReference: HostRef, scope: { workspacePath?: string }) {
    const killTmuxSessions = vi.fn(async (_input: unknown) => ok);
    const dependencies = {
      getTerminalsRuntimeClient: async () => ({
        kill: async () => ({ success: false, error: { type: 'not-found', message: 'gone' } }),
        killTmuxSessions,
      }),
    } as unknown as SessionCleanupDependencies;
    await killLifecycleTerminalSessions(
      dependencies,
      { ...operation, hostRef: formatHostRef(hostReference) },
      scope,
      terminalTargets
    );
    expect(killTmuxSessions).toHaveBeenCalledOnce();
    return killTmuxSessions.mock.calls[0]![0];
  }

  it.each([
    ['local', LOCAL_HOST_REF, 'local:local'],
    ['SSH', hostRef('remote', 'conn1'), 'remote:conn1'],
  ])('asks a %s host for their workspace-qualified identity', async (_name, host, key) => {
    await expect(killTmuxInput(host, { workspacePath: '/workspace/task' })).resolves.toEqual({
      // Agents and older terminals are known by the bare id; only terminals are qualified.
      sessionIdentities: [legacy, agent, `v1\0${key}\0posix:/workspace/task:${legacy}`],
      workspaceLabel: 'task',
    });
  });

  it('asks for the bare ids alone when the workspace is not known', async () => {
    await expect(killTmuxInput(LOCAL_HOST_REF, {})).resolves.toEqual({
      sessionIdentities: [legacy, agent],
      workspaceLabel: undefined,
    });
  });
});

describe('session cleanup through the runtime broker', () => {
  const remote = hostRef('remote', 'conn1');
  const db = undefined as never;

  it('asks the task host for the ACP, TUI and terminals clients', async () => {
    const host = recordingHost();
    const cleanup = createLifecycleSessionCleanup(host.runtimes);

    await cleanup.killAcp(db, operation, everything);
    await cleanup.killTerminals(db, operation, context, everything);

    expect(host.client.mock.calls).toEqual([[remote], [remote], [remote]]);
    expect(host.calls).toEqual(allCalls);
  });

  it('rejects with the broker’s error when the host runtime cannot be resolved', async () => {
    const unavailable = runtimeHostUnavailable(remote, 'offline', 'SSH host is offline');
    const client = vi.fn(async (_host: HostRef) => ({
      success: false as const,
      error: unavailable,
    }));
    const cleanup = createLifecycleSessionCleanup({ client } as unknown as Pick<
      RuntimeBroker,
      'client'
    >);

    await expect(cleanup.killAcp(db, operation, everything)).rejects.toMatchObject(unavailable);
    await expect(cleanup.killTerminals(db, operation, context, everything)).rejects.toMatchObject(
      unavailable
    );

    expect(client.mock.calls).toEqual([[remote], [remote]]);
  });
});

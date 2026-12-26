import { negotiateProtocol, workspaceWireContract } from '@emdash/core/workspace-server';
import { err, ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { systemClock } from '@emdash/shared/scheduling';
import {
  createController,
  defineContract,
  procedure,
  memoryTransportPair,
  serve,
} from '@emdash/wire/rpc';
import { expect, it, vi } from 'vitest';
import { HostRuntimeConnection } from './host-runtime-connection';
import { legacyCancelInput, legacyQueueHandlers } from './testing/queue-v1-2-17';

const currentPeer = defineContract({
  initialize: workspaceWireContract.initialize,
  acp: defineContract({
    cancelTurn: workspaceWireContract.acp.cancelTurn,
    editQueuedPrompt: workspaceWireContract.acp.editQueuedPrompt,
  }),
  workspaceRegistry: defineContract({
    createWorktree: workspaceWireContract.workspaceRegistry.createWorktree,
  }),
});
const connectionOptions = {
  clock: systemClock,
  openTimeoutMs: 2000,
  initializeTimeoutMs: 2000,
  healthTimeoutMs: 2000,
  onDisconnect() {},
  onRequestTimeout() {},
};

function initializeAs(version: string, appVersion = 'test') {
  return ({ protocolVersion }: { protocolVersion: string }) => {
    const result = negotiateProtocol(protocolVersion, version);
    if (!result.compatible) throw new Error('incompatible major');
    return ok({
      ...result,
      protocolVersion: version,
      server: { appVersion, daemonId: 'test', startedAt: 0 },
    });
  };
}

const legacyPeer = defineContract({
  initialize: workspaceWireContract.initialize,
  acp: defineContract({
    cancelTurn: procedure({
      input: legacyCancelInput,
      output: workspaceWireContract.acp.cancelTurn.output,
    }),
    editQueuedPrompt: workspaceWireContract.acp.editQueuedPrompt,
  }),
});

it('gates guarded queue operations on the negotiated physical channel; Stop still reaches 13.3', async () => {
  const scope = createScope();
  const cancel = vi.fn(async () => ok<void>());
  const legacy = legacyQueueHandlers({ cancelTurn: cancel, readyRecord: () => undefined });
  const edit = vi.fn(legacy.editQueuedPrompt);
  const guarded = vi.fn(
    async (_input: { conversationId: string; expectedTurnId?: string | null }) => ok<void>()
  );
  let version = '13.4.0';
  const connection = new HostRuntimeConnection({
    scope,
    ...connectionOptions,
    open: async () => {
      const { left, right } = memoryTransportPair();
      const initialize = initializeAs(version);
      scope.add(
        serve(
          right,
          version === '13.3.0'
            ? createController(legacyPeer, {
                initialize,
                acp: { ...legacy, editQueuedPrompt: edit },
              })
            : createController(currentPeer, {
                initialize,
                acp: { cancelTurn: guarded, editQueuedPrompt: () => ok<void>() },
              })
        )
      );
      return left;
    },
  });
  try {
    const target = { kind: 'ssh', sshConnectionId: 'test', socketPath: '/test' } as const;
    await connection.establish(target, scope.signal);
    const client = connection.client.acp;
    const editInput = { conversationId: 'c', id: 'B', input: { text: 'edited' } };
    expect(await client.cancelTurn({ conversationId: 'c', expectedTurnId: 'A' })).toEqual(ok());
    expect(guarded).toHaveBeenCalledWith(
      { conversationId: 'c', expectedTurnId: 'A' },
      expect.anything()
    );
    expect(await client.editQueuedPrompt(editInput)).toEqual(ok());
    version = '13.3.0';
    await connection.establish(target, scope.signal);
    for (const expectedTurnId of ['A', null]) {
      await expect(
        client.cancelTurn({ conversationId: 'c', expectedTurnId })
      ).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
        delivery: 'not-sent',
        message: expect.stringContaining('current turn will finish first'),
      });
    }
    expect(cancel).not.toHaveBeenCalled();
    await expect(client.editQueuedPrompt(editInput)).rejects.toMatchObject({
      code: 'CONTRACT_MISMATCH',
      delivery: 'not-sent',
    });
    expect(edit).not.toHaveBeenCalled();
    expect(await client.cancelTurn({ conversationId: 'c' })).toEqual(ok());
    expect(cancel).toHaveBeenCalledExactlyOnceWith('c');
  } finally {
    await scope.dispose();
  }
});

it('fails closed for untrusted worktrees on 13.5 and strips the marker for trusted worktrees', async () => {
  const scope = createScope();
  const requests: unknown[] = [];
  const contract = defineContract({
    initialize: workspaceWireContract.initialize,
    workspaceRegistry: defineContract({
      createWorktree: workspaceWireContract.workspaceRegistry.createWorktree,
    }),
  });
  const connection = new HostRuntimeConnection({
    scope,
    ...connectionOptions,
    open: async () => {
      const { left, right } = memoryTransportPair();
      scope.add(
        right.onMessage((message) => {
          if (message.kind === 'call' && message.path === 'workspaceRegistry.createWorktree')
            requests.push(message.input);
        })
      );
      scope.add(
        serve(
          right,
          createController(contract, {
            initialize: initializeAs('13.5.0'),
            workspaceRegistry: {
              createWorktree: () =>
                err({ type: 'repository-not-found' as const, repositoryId: 'repo' }),
            },
          })
        )
      );
      return left;
    },
  });
  try {
    await connection.establish(
      { kind: 'ssh', sshConnectionId: 'test', socketPath: '/test' },
      scope.signal
    );
    const input = {
      workspaceId: 'w',
      repositoryId: 'repo',
      branch: 'feature',
      baseRef: 'main',
      path: '/tmp/w',
      preservePatterns: [],
      untrusted: true,
    };
    await expect(connection.client.workspaceRegistry.createWorktree(input)).rejects.toMatchObject({
      code: 'CONTRACT_MISMATCH',
      delivery: 'not-sent',
    });
    expect(requests).toEqual([]);

    await expect(
      connection.client.workspaceRegistry.createWorktree({ ...input, untrusted: false })
    ).resolves.toMatchObject({ success: false });
    expect(requests).toEqual(
      [{ ...input, untrusted: false }].map(({ untrusted: _untrusted, ...rest }) => rest)
    );
  } finally {
    await scope.dispose();
  }
});

it('sends the exact legacy rename on earlier channels and restores attribution after reconnect', async () => {
  const scope = createScope();
  const requests: unknown[] = [];
  const contract = defineContract({
    initialize: workspaceWireContract.initialize,
    conversations: defineContract({ rename: workspaceWireContract.conversations.rename }),
  });
  let version = '13.6.0';
  const connection = new HostRuntimeConnection({
    scope,
    ...connectionOptions,
    open: async () => {
      const { left, right } = memoryTransportPair();
      // Inspect the actual call before an old schema could silently strip an unknown key.
      scope.add(
        right.onMessage((message) => {
          if (message.kind === 'call' && message.path === 'conversations.rename')
            requests.push(message.input);
        })
      );
      scope.add(
        serve(
          right,
          createController(contract, {
            initialize: initializeAs(version, version === '13.4.0' ? '0.1.23' : 'test'),
            conversations: {
              rename: ({ conversationId }) =>
                err({ type: 'conversation-not-found' as const, conversationId, message: 'gone' }),
            },
          })
        )
      );
      return left;
    },
  });
  try {
    const client = connection.client.conversations;
    const input = { conversationId: 'c', title: 'Title' };
    for (const peer of ['13.6.0', '13.5.0', '13.4.0', '13.3.0', '13.5.0', '13.6.0']) {
      version = peer;
      await connection.establish(
        { kind: 'ssh', sshConnectionId: 'test', socketPath: '/test' },
        scope.signal
      );
      for (const source of ['manual', 'provider'] as const) {
        const request = { ...input, source };
        expect((await client.rename(request)).success).toBe(false);
        expect(requests.splice(0)).toStrictEqual([
          peer === '13.5.0' || peer === '13.6.0' ? request : input,
        ]);
      }
    }
  } finally {
    await scope.dispose();
  }
});

it('refuses calls that would run team commands on 13.6 and leaves everything else alone', async () => {
  const scope = createScope();
  const requests: string[] = [];
  let version = '13.6.0';
  let resolved: Record<string, unknown> | null = {};
  const registry = workspaceWireContract.workspaceRegistry;
  const contract = defineContract({
    initialize: workspaceWireContract.initialize,
    workspaceRegistry: defineContract({
      getProjectConfig: registry.getProjectConfig,
      activateWorkspace: registry.activateWorkspace,
      runScript: registry.runScript,
      deactivateWorkspace: registry.deactivateWorkspace,
      deleteWorkspace: registry.deleteWorkspace,
      deleteWorktree: registry.deleteWorktree,
    }),
  });
  const base = {
    preservePatterns: { value: ['.env'], from: 'team' },
    env: { value: {}, from: 'built-in' },
    autoRunSetup: { value: true, from: 'built-in' },
    autoRunRun: { value: false, from: 'built-in' },
  };
  const notFound = { type: 'workspace-not-found' as const, workspaceId: 'w' };
  const connection = new HostRuntimeConnection({
    scope,
    ...connectionOptions,
    open: async () => {
      const { left, right } = memoryTransportPair();
      scope.add(
        right.onMessage((message) => {
          if (message.kind === 'call' && message.path !== 'initialize') {
            requests.push(message.path.replace('workspaceRegistry.', ''));
          }
        })
      );
      scope.add(
        serve(
          right,
          createController(contract, {
            initialize: initializeAs(version),
            workspaceRegistry: {
              getProjectConfig: () => {
                if (resolved === null) throw new Error('config read failed');
                return ok({
                  workspaceId: 'w',
                  repositoryId: 'w',
                  resolved: { ...base, ...resolved },
                  personalConfig: {},
                  sources: {
                    preservePatterns: [],
                    prepare: [],
                    setup: [],
                    run: [],
                    teardown: [],
                    shellSetup: [],
                  },
                  legacyDesktopSettingsMigrated: true,
                } as never);
              },
              activateWorkspace: () => err(notFound),
              runScript: () => err(notFound),
              deactivateWorkspace: () => ok(undefined),
              deleteWorkspace: () => ok(undefined),
              deleteWorktree: () => ok(undefined),
            },
          })
        )
      );
      return left;
    },
  });
  const target = { kind: 'ssh', sshConnectionId: 'test', socketPath: '/test' } as const;
  const client = connection.client.workspaceRegistry;
  const start = {
    activateWorkspace: () => client.activateWorkspace({ workspaceId: 'w' }),
    runScript: () => client.runScript({ workspaceId: 'w', script: 'run', provenance: 'manual' }),
  };
  const teardown = {
    deactivateWorkspace: () => client.deactivateWorkspace({ workspaceId: 'w' }),
    deleteWorkspace: () => client.deleteWorkspace({ workspaceId: 'w' }),
    deleteWorktree: () => client.deleteWorktree({ workspaceId: 'w', deleteBranch: false }),
  };
  const all = { ...start, ...teardown };
  const expectRefused = async (calls: Record<string, () => Promise<unknown>>) => {
    for (const call of Object.values(calls)) {
      await expect(call()).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
        delivery: 'not-sent',
        message: expect.stringContaining('Update this machine’s workspace server'),
      });
      expect(requests.splice(0)).toEqual(['getProjectConfig']);
    }
  };
  const expectSent = async (calls: Record<string, () => Promise<unknown>>) => {
    for (const [name, call] of Object.entries(calls)) {
      await call();
      expect(requests.splice(0)).toEqual(['getProjectConfig', name]);
    }
  };
  try {
    await connection.establish(target, scope.signal);
    for (const field of ['prepare', 'setup', 'run', 'teardown', 'shellSetup']) {
      resolved = { [field]: { value: 'x', from: 'team' } };
      await expectRefused(start);
      await (field === 'teardown' ? expectRefused : expectSent)(teardown);
    }
    // A personal teardown would still run behind the team shell setup.
    resolved = {
      teardown: { value: 'mine', from: 'personal' },
      shellSetup: { value: 'x', from: 'team' },
    };
    await expectRefused(all);
    // No team commands: personal, host and blank team values all keep working.
    resolved = {
      setup: { value: 'mine', from: 'personal' },
      run: { value: '', from: 'team' },
      teardown: { value: 'mine', from: 'personal' },
      shellSetup: { value: 'source host', from: 'host-default' },
    };
    await expectSent(all);
    // A config that cannot be read is not treated as safe.
    resolved = null;
    for (const call of Object.values(all)) {
      await expect(call()).rejects.toThrow();
      expect(requests.splice(0)).toEqual(['getProjectConfig']);
    }

    // The decision follows the current channel: an updated Host does its own gating.
    version = '13.7.0';
    await connection.establish(target, scope.signal);
    for (const [name, call] of Object.entries(all)) {
      await call();
      expect(requests.splice(0)).toEqual([name]);
    }
  } finally {
    await scope.dispose();
  }
});

it.each([
  { version: '13.7.0', sent: { workspaceId: 'w', deleteBranch: false } },
  { version: '13.8.0', sent: { workspaceId: 'w', deleteBranch: true, branch: 'task/a' } },
])('asks a $version Host to delete a branch only if it picks the right one', async (peer) => {
  const scope = createScope();
  const received = vi.fn();
  const contract = defineContract({
    initialize: workspaceWireContract.initialize,
    workspaceRegistry: defineContract({
      deleteWorktree: workspaceWireContract.workspaceRegistry.deleteWorktree,
    }),
  });
  const connection = new HostRuntimeConnection({
    ...connectionOptions,
    scope,
    open: async () => {
      const { left, right } = memoryTransportPair();
      scope.add(
        serve(
          right,
          createController(contract, {
            initialize: initializeAs(peer.version),
            workspaceRegistry: {
              deleteWorktree: (input) => {
                received(input);
                return ok(undefined);
              },
            },
          })
        )
      );
      return left;
    },
  });
  try {
    await connection.establish(
      { kind: 'ssh', sshConnectionId: 'test', socketPath: '/test' },
      scope.signal
    );
    await connection.client.workspaceRegistry.deleteWorktree({
      workspaceId: 'w',
      deleteBranch: true,
      branch: 'task/a',
    });
    expect(received).toHaveBeenCalledExactlyOnceWith(peer.sent);
  } finally {
    await scope.dispose();
  }
});

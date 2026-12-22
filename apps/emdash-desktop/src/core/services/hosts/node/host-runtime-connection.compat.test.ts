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
    clock: systemClock,
    openTimeoutMs: 2000,
    initializeTimeoutMs: 2000,
    healthTimeoutMs: 2000,
    onDisconnect() {},
    onRequestTimeout() {},
    open: async () => {
      const { left, right } = memoryTransportPair();
      const initialize = ({ protocolVersion }: { protocolVersion: string }) => {
        const result = negotiateProtocol(protocolVersion, version);
        if (!result.compatible) throw new Error('incompatible major');
        return ok({
          ...result,
          protocolVersion: version,
          server: { appVersion: 'test', daemonId: 'test', startedAt: 0 },
        });
      };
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
    clock: systemClock,
    openTimeoutMs: 2000,
    initializeTimeoutMs: 2000,
    healthTimeoutMs: 2000,
    onDisconnect() {},
    onRequestTimeout() {},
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
            initialize: ({ protocolVersion }) => {
              const result = negotiateProtocol(protocolVersion, '13.5.0');
              if (!result.compatible) throw new Error('incompatible major');
              return ok({
                ...result,
                protocolVersion: '13.5.0',
                server: { appVersion: 'test', daemonId: 'test', startedAt: 0 },
              });
            },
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
    clock: systemClock,
    openTimeoutMs: 2000,
    initializeTimeoutMs: 2000,
    healthTimeoutMs: 2000,
    onDisconnect() {},
    onRequestTimeout() {},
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
            initialize: ({ protocolVersion }) => {
              const result = negotiateProtocol(protocolVersion, version);
              if (!result.compatible) throw new Error('incompatible major');
              return ok({
                ...result,
                protocolVersion: version,
                server: {
                  appVersion: version === '13.4.0' ? '0.1.23' : 'test',
                  daemonId: 'test',
                  startedAt: 0,
                },
              });
            },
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

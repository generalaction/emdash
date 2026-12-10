import { negotiateProtocol, workspaceWireContract } from '@emdash/core/workspace-server';
import { ok } from '@emdash/shared';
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

import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { err, ok, type Result } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import {
  conversationTmuxSessionIdentity,
  executeConversationRemoval,
  tombstoneConversationForRemoval,
  type ConversationRemovalBroker,
} from './conversation-removal';

describe('tombstoneConversationForRemoval', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });

  afterEach(() => {
    fixture.close();
  });

  function seedConversation(id: string): void {
    createConversationRegistry(fixture.db).adopt({
      id,
      title: `Conversation ${id}`,
      provider: 'claude',
      type: 'acp',
      location: 'local',
      lastObservedAt: '2026-01-01T00:00:00.000Z',
      observedStatus: 'present',
    });
  }

  it('writes the frozen tombstone atomically; the row stays live as the pending state', () => {
    seedConversation('conv-1');

    const written = fixture.db.transaction((tx) =>
      tombstoneConversationForRemoval(tx, { conversationId: 'conv-1', createdAt: 1_000 })
    );

    expect(written.outcome).toBe('tombstoned');
    const row = createConversationRegistry(fixture.db).getLive('conv-1');
    expect(row?.deletionTombstone).toEqual({
      version: '1',
      targetRecordId: 'conv-1',
      tombstonedAt: 1_000,
    });
  });

  it('suppresses duplicates without overwriting the first write', () => {
    seedConversation('conv-2');
    fixture.db.transaction((tx) =>
      tombstoneConversationForRemoval(tx, { conversationId: 'conv-2', createdAt: 1_000 })
    );

    const second = fixture.db.transaction((tx) =>
      tombstoneConversationForRemoval(tx, { conversationId: 'conv-2', createdAt: 2_000 })
    );

    expect(second.outcome).toBe('duplicate');
    expect(
      createConversationRegistry(fixture.db).getLive('conv-2')?.deletionTombstone
    ).toMatchObject({ tombstonedAt: 1_000 });
  });

  it('treats absent and untracked rows as duplicates (nothing to mark)', () => {
    const absent = fixture.db.transaction((tx) =>
      tombstoneConversationForRemoval(tx, { conversationId: 'conv-missing', createdAt: 1_000 })
    );
    expect(absent.outcome).toBe('duplicate');

    seedConversation('conv-3');
    createConversationRegistry(fixture.db).untrack(['conv-3'], '2026-01-01T00:00:00.000Z');
    const untracked = fixture.db.transaction((tx) =>
      tombstoneConversationForRemoval(tx, { conversationId: 'conv-3', createdAt: 1_000 })
    );
    expect(untracked.outcome).toBe('duplicate');
  });
});

describe('executeConversationRemoval', () => {
  type SessionKillMock = Mock<(input: { conversationId: string }) => Promise<unknown>>;
  type IndexDeleteMock = Mock<
    (input: { conversationId: string }) => Promise<Result<void, { type: string; message?: string }>>
  >;

  type TmuxKillMock = Mock<(input: { sessionIdentities: string[] }) => Promise<unknown>>;

  function fakeBroker(overrides: {
    reachable?: boolean;
    terminateAcp?: SessionKillMock;
    deleteTui?: SessionKillMock;
    killTmux?: TmuxKillMock;
    deleteRecord?: IndexDeleteMock;
  }) {
    const calls: string[] = [];
    const terminateAcp: SessionKillMock =
      overrides.terminateAcp ??
      vi.fn(async () => {
        calls.push('acp.terminate');
        return ok(undefined);
      });
    const deleteTui: SessionKillMock =
      overrides.deleteTui ??
      vi.fn(async () => {
        calls.push('tuiAgents.delete');
        return ok(undefined);
      });
    const killTmux: TmuxKillMock =
      overrides.killTmux ??
      vi.fn(async () => {
        calls.push('terminals.killTmuxSessions');
        return ok(undefined);
      });
    const deleteRecord: IndexDeleteMock =
      overrides.deleteRecord ??
      vi.fn(async () => {
        calls.push('conversations.delete');
        return ok(undefined);
      });
    const broker: ConversationRemovalBroker = {
      client: async () =>
        (overrides.reachable ?? true)
          ? ok({
              acp: { terminate: terminateAcp },
              tuiAgents: { delete: deleteTui },
              terminals: { killTmuxSessions: killTmux },
              conversations: { delete: deleteRecord },
            })
          : err({ type: 'ssh-connection-failed', message: 'down' }),
    };
    return { broker, calls, terminateAcp, deleteTui, killTmux, deleteRecord };
  }

  it('kills both session surfaces before deleting the index record', async () => {
    const host = fakeBroker({});

    const outcome = await executeConversationRemoval(host.broker, LOCAL_HOST_REF, 'conv-1');

    expect(outcome).toBe('ok');
    // Session kill is part of the verb (spec §4.3) — strictly ordered before the delete;
    // the conversations runtime also owns best-effort attachment cleanup.
    expect(host.calls).toEqual(['acp.terminate', 'tuiAgents.delete', 'conversations.delete']);
    expect(host.terminateAcp).toHaveBeenCalledWith({ conversationId: 'conv-1' });
    expect(host.deleteTui).toHaveBeenCalledWith({ conversationId: 'conv-1' });
    expect(host.deleteRecord).toHaveBeenCalledWith({ conversationId: 'conv-1' });
  });

  it('ends the tmux session of an agent the runtime does not know, by its identity', async () => {
    // After a restart the TUI runtime only knows the agents it resumed; `tuiAgents.delete`
    // ends nothing of any other, whose tmux session is still running.
    const host = fakeBroker({});
    const identity = conversationTmuxSessionIdentity({
      id: 'conv-1',
      projectId: 'project-1',
      taskId: 'task-1',
    });

    const outcome = await executeConversationRemoval(
      host.broker,
      LOCAL_HOST_REF,
      'conv-1',
      identity
    );

    expect(outcome).toBe('ok');
    expect(host.calls).toEqual([
      'acp.terminate',
      'tuiAgents.delete',
      'terminals.killTmuxSessions',
      'conversations.delete',
    ]);
    expect(host.killTmux).toHaveBeenCalledExactlyOnceWith({
      sessionIdentities: ['project-1:task-1:conv-1'],
    });
  });

  it('has no tmux identity for a conversation that belongs to no task', () => {
    expect(
      conversationTmuxSessionIdentity({ id: 'conv-1', projectId: 'project-1', taskId: null })
    ).toBeUndefined();
    expect(
      conversationTmuxSessionIdentity({ id: 'conv-1', projectId: null, taskId: 'task-1' })
    ).toBeUndefined();
  });

  it('deletes the record even when session kills fail', async () => {
    const host = fakeBroker({
      terminateAcp: vi.fn(async () => {
        throw new Error('acp runtime crashed');
      }),
      deleteTui: vi.fn(async () => {
        throw new Error('tui runtime crashed');
      }),
      killTmux: vi.fn(async () => {
        throw new Error('terminals runtime crashed');
      }),
    });

    const outcome = await executeConversationRemoval(
      host.broker,
      LOCAL_HOST_REF,
      'conv-1',
      'project-1:task-1:conv-1'
    );

    expect(outcome).toBe('ok');
    expect(host.deleteRecord).toHaveBeenCalledWith({ conversationId: 'conv-1' });
  });

  it('reports unreachable when the broker cannot resolve the host', async () => {
    const host = fakeBroker({ reachable: false });

    const outcome = await executeConversationRemoval(host.broker, LOCAL_HOST_REF, 'conv-1');

    expect(outcome).toBe('unreachable');
    expect(host.deleteRecord).not.toHaveBeenCalled();
  });

  it('reports an index delete error as a transient failure', async () => {
    const failed = fakeBroker({
      deleteRecord: vi.fn(async () => err({ type: 'index-io-error', message: 'disk' })),
    });
    await expect(
      executeConversationRemoval(failed.broker, LOCAL_HOST_REF, 'conv-1')
    ).resolves.toEqual({
      failed: { class: 'transient', stage: 'remove', message: 'disk' },
    });
  });
});

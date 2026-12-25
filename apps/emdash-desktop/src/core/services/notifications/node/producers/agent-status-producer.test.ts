import { log } from '@emdash/shared/logger';
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@core/primitives/agents/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { agentNotificationInputFromEvent, notificationMapping } from './agent-status-mapping';
import { installAgentStatusNotificationProducer } from './agent-status-producer';

vi.mock('@emdash/shared/logger', () => ({ log: { warn: vi.fn() } }));

function event(overrides: Partial<AgentEvent> = {}): AgentEvent {
  return {
    type: 'notification',
    providerId: 'codex',
    projectId: 'project-1',
    taskId: 'task-1',
    conversationId: 'conv-1',
    timestamp: 123,
    payload: { notificationType: 'permission_prompt' },
    ...overrides,
  };
}

describe('agent status notification producer', () => {
  it('maps attention events to agent-attention notifications', () => {
    const input = agentNotificationInputFromEvent(event(), 'Codex', 'Fix tests');

    expect(input).toEqual({
      kind: 'agent-attention',
      groupKey: 'conversation:conv-1',
      dedupeKey: 'conv-1:notification:123',
      title: 'Codex - Fix tests',
      body: 'Your agent is waiting for input',
      sound: 'needs_attention',
      target: {
        kind: 'task',
        projectId: 'project-1',
        taskId: 'task-1',
        conversationId: 'conv-1',
      },
      source: {
        kind: 'conversation',
        projectId: 'project-1',
        taskId: 'task-1',
        conversationId: 'conv-1',
      },
    });
  });

  it('maps stop events to completion notifications', () => {
    const input = agentNotificationInputFromEvent(
      event({ type: 'stop', payload: {} }),
      'Claude',
      null
    );

    expect(input).toMatchObject({
      kind: 'agent-complete',
      title: 'Claude',
      body: 'Your agent has finished working',
      sound: 'task_complete',
      source: {
        kind: 'conversation',
        projectId: 'project-1',
        taskId: 'task-1',
        conversationId: 'conv-1',
      },
    });
  });

  it('ignores non-attention notification events', () => {
    expect(
      notificationMapping(event({ payload: { notificationType: 'auth_success' } }))
    ).toBeNull();
  });

  it('catches a failing task lookup without an unhandled rejection', async () => {
    const service = { publish: vi.fn() };
    let onEvent!: (event: AgentEvent) => void;
    const unsubscribe = installAgentStatusNotificationProducer(service, {
      db: {
        select: () => {
          throw new Error('database unavailable');
        },
      } as never as AppDb,
      onAgentEvent: (handler) => {
        onEvent = handler;
        return () => {};
      },
      resolveProviderName: () => 'Codex',
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      onEvent(event());
      await vi.waitFor(() =>
        expect(log.warn).toHaveBeenCalledWith(
          'AgentStatusNotificationProducer: failed to publish notification',
          expect.objectContaining({ error: 'Error: database unavailable' })
        )
      );
      expect(unhandled).toEqual([]);
      expect(service.publish).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      unsubscribe();
    }
  });
});

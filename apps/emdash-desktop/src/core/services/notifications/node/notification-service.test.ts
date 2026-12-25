import { ok } from '@emdash/shared';
import { ManualClock } from '@emdash/shared/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppNotification, PublishNotification } from '../api';
import type { NotificationSink, NotificationStore } from '../api/ports';
import { NotificationService } from './notification-service';

class MemoryNotificationStore implements NotificationStore {
  readonly rows = new Map<string, AppNotification>();

  constructor(initial: AppNotification[] = []) {
    for (const notification of initial) this.rows.set(notification.id, notification);
  }

  async loadRecent(options: { maxRows: number; since: number }) {
    return [...this.rows.values()]
      .filter((notification) => notification.createdAt >= options.since)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, options.maxRows);
  }

  async insert(notification: AppNotification) {
    this.rows.set(notification.id, notification);
    return ok<void>();
  }

  async markRead(ids: string[], at: number) {
    for (const id of ids) {
      const notification = this.rows.get(id);
      if (notification) this.rows.set(id, { ...notification, readAt: at });
    }
    return ok<void>();
  }

  async markAllRead(at: number) {
    for (const [id, notification] of this.rows) {
      this.rows.set(id, { ...notification, readAt: at });
    }
    return ok<void>();
  }

  async remove(ids: string[]) {
    for (const id of ids) this.rows.delete(id);
    return ok<void>();
  }

  async prune() {
    return ok<void>();
  }
}

function input(overrides: Partial<PublishNotification> = {}): PublishNotification {
  return {
    kind: 'agent-attention',
    groupKey: 'conversation:1',
    title: 'Codex - Task',
    body: 'Your agent is waiting for input',
    sound: 'needs_attention',
    target: { kind: 'task', projectId: 'project-1', taskId: 'task-1', conversationId: 'conv-1' },
    source: {
      kind: 'conversation',
      projectId: 'project-1',
      taskId: 'task-1',
      conversationId: 'conv-1',
    },
    ...overrides,
  };
}

describe('NotificationService', () => {
  let service: NotificationService | null = null;

  afterEach(() => {
    service?.dispose();
    service = null;
  });

  it('dedupes duplicate publish requests and collapses unread group entries', () => {
    const clock = new ManualClock();
    service = new NotificationService({
      store: new MemoryNotificationStore(),
      clock,
      routingContext: routingContext,
    });

    const firstId = service.publish(input({ dedupeKey: 'one' }));
    const duplicateId = service.publish(input({ dedupeKey: 'one' }));
    const secondId = service.publish(input({ dedupeKey: 'two' }));

    expect(duplicateId).toBe(firstId);
    expect(secondId).not.toBe(firstId);

    const list = service.snapshot();
    expect(Object.keys(list)).toEqual([secondId]);
    expect(list[secondId]?.count).toBe(2);
  });

  it('hydrates recent notifications without delivering them', async () => {
    const clock = new ManualClock();
    const existing: AppNotification = {
      ...input(),
      id: 'existing',
      count: 1,
      createdAt: clock.now(),
      readAt: null,
    };
    const sink: NotificationSink = { id: 'system', deliver: vi.fn() };
    service = new NotificationService({
      store: new MemoryNotificationStore([existing]),
      clock,
      routingContext: routingContext,
    });
    service.registerSink(sink);

    await service.initialize();
    expect(service.snapshot().existing).toEqual(existing);
    expect(sink.deliver).not.toHaveBeenCalled();
  });

  it('routes flushed batches to registered sinks', async () => {
    const clock = new ManualClock();
    const systemSink: NotificationSink = { id: 'system', deliver: vi.fn() };
    const soundSink: NotificationSink = { id: 'sound', deliver: vi.fn() };
    service = new NotificationService({
      store: new MemoryNotificationStore(),
      clock,
      routingContext: routingContext,
      batchWindowMs: 1,
    });
    service.registerSink(systemSink);
    service.registerSink(soundSink);

    const id = service.publish(input());
    await clock.runAll();

    await vi.waitFor(() =>
      expect(systemSink.deliver).toHaveBeenCalledWith(
        expect.objectContaining({ notification: expect.objectContaining({ id }) })
      )
    );
    await vi.waitFor(() =>
      expect(soundSink.deliver).toHaveBeenCalledWith(
        expect.objectContaining({ notification: expect.objectContaining({ id }) })
      )
    );
  });

  it.each([2, 3])(
    'summarizes a batch of %i grouped events with the unread group count',
    async (events) => {
      const clock = new ManualClock();
      const systemSink: NotificationSink = { id: 'system', deliver: vi.fn() };
      service = new NotificationService({
        store: new MemoryNotificationStore(),
        clock,
        routingContext: routingContext,
      });
      service.registerSink(systemSink);

      let latestId = '';
      for (let i = 0; i < events; i++) latestId = service.publish(input());
      expect(service.snapshot()[latestId]?.count).toBe(events);

      await clock.runAll();

      await vi.waitFor(() =>
        expect(systemSink.deliver).toHaveBeenCalledWith(
          expect.objectContaining({
            summary: {
              title: 'Codex - Task',
              body: `Your agent is waiting for input (${events} notifications)`,
            },
          })
        )
      );
    }
  );

  it('does not count an earlier delivery batch in a later turn', async () => {
    const clock = new ManualClock();
    const systemSink: NotificationSink = { id: 'system', deliver: vi.fn() };
    service = new NotificationService({
      store: new MemoryNotificationStore(),
      clock,
      routingContext,
    });
    service.registerSink(systemSink);

    service.publish(input());
    await clock.runAll();
    await vi.waitFor(() => expect(systemSink.deliver).toHaveBeenCalledOnce());

    service.publish(input());
    await clock.runAll();
    await vi.waitFor(() => expect(systemSink.deliver).toHaveBeenCalledTimes(2));

    expect(systemSink.deliver.mock.calls[1]?.[0].summary).toEqual({
      title: 'Codex - Task',
      body: 'Your agent is waiting for input',
    });
  });

  it('emits delivery stream events', () => {
    service = new NotificationService({
      store: new MemoryNotificationStore(),
      routingContext: routingContext,
    });
    const events: unknown[] = [];
    const unsubscribe = service
      .deliveryHost()
      .resolve(undefined)
      .subscribe((update) => {
        if (typeof update.delta === 'object' && update.delta !== null && 'event' in update.delta) {
          events.push(update.delta.event);
        }
      });

    service.emitDelivery({ type: 'sound', sound: 'needs_attention', notificationId: 'n-1' });
    unsubscribe();

    expect(events).toEqual([{ type: 'sound', sound: 'needs_attention', notificationId: 'n-1' }]);
  });
});

function routingContext() {
  return {
    appFocused: false,
    settings: {
      enabled: true,
      sound: true,
      osNotifications: true,
      soundFocusMode: 'always' as const,
    },
  };
}

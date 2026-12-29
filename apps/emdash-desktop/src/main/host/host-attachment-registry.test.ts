import { EventEmitter } from 'node:events';
import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import { deferred } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { HostAttachmentRegistry } from './host-attachment-registry';

describe('HostAttachmentRegistry', () => {
  it('replays runtime-ready hosts established before registry construction', async () => {
    const fixture = createFixture({ connectedIds: ['ssh-1'] });
    const attach = vi.fn();

    fixture.registry.register({ label: 'late', attach, detach: vi.fn() });

    await vi.waitFor(() => {
      expect(attach).toHaveBeenCalledWith(LOCAL_HOST_REF);
      expect(attach).toHaveBeenCalledWith(hostRef('remote', 'ssh-1'));
    });
    await fixture.registry.dispose();
  });

  it('replays attached hosts to late participants', async () => {
    const fixture = createFixture();
    const attach = vi.fn();

    fixture.ssh.emit('connection-event', connected('ssh-1'));
    fixture.registry.register({ label: 'late', attach, detach: vi.fn() });

    await vi.waitFor(() => {
      expect(attach).toHaveBeenCalledWith(LOCAL_HOST_REF);
      expect(attach).toHaveBeenCalledWith(hostRef('remote', 'ssh-1'));
    });
    await fixture.registry.dispose();
  });

  it('serializes attach and detach for each host', async () => {
    const fixture = createFixture();
    const attached = deferred<void>();
    const calls: string[] = [];
    fixture.registry.register({
      label: 'serialized',
      async attach(host) {
        if (host.type === 'local') return;
        calls.push('attach:start');
        await attached.promise;
        calls.push('attach:end');
      },
      detach(host) {
        if (host.type === 'remote') calls.push('detach');
      },
    });

    fixture.ssh.emit('connection-event', connected('ssh-1'));
    await vi.waitFor(() => expect(calls).toEqual(['attach:start']));
    fixture.invalidate({ connectionId: 'ssh-1', reason: 'connection-lost' });
    await Promise.resolve();
    expect(calls).toEqual(['attach:start']);

    attached.resolve();
    await vi.waitFor(() => expect(calls).toEqual(['attach:start', 'attach:end', 'detach']));
    await fixture.registry.dispose();
  });

  it('detaches on remote-machine invalidation but not an ordinary SSH disconnect', async () => {
    const fixture = createFixture();
    const detach = vi.fn();
    fixture.registry.register({ label: 'lifecycle', attach: vi.fn(), detach });
    fixture.ssh.emit('connection-event', connected('ssh-1'));
    await vi.waitFor(() =>
      expect(fixture.registry.attachedHosts()).toContainEqual(hostRef('remote', 'ssh-1'))
    );

    fixture.ssh.emit('connection-event', { type: 'disconnected', connectionId: 'ssh-1' });
    await Promise.resolve();
    expect(detach).not.toHaveBeenCalledWith(hostRef('remote', 'ssh-1'));
    expect(fixture.registry.attachedHosts()).toContainEqual(hostRef('remote', 'ssh-1'));

    fixture.invalidate({ connectionId: 'ssh-1', reason: 'connection-lost' });
    await vi.waitFor(() => expect(detach).toHaveBeenCalledWith(hostRef('remote', 'ssh-1')));
    expect(fixture.registry.attachedHosts()).not.toContainEqual(hostRef('remote', 'ssh-1'));
    await fixture.registry.dispose();
  });

  it('detaches every host before attaching it again, in registration order', async () => {
    const fixture = createFixture();
    const calls: string[] = [];
    const participant = (label: string) => ({
      label,
      attach: (host: HostRef) => void calls.push(`${label} attach ${host.id}`),
      detach: (host: HostRef) => void calls.push(`${label} detach ${host.id}`),
    });
    fixture.registry.register(participant('backfill'));
    fixture.registry.register(participant('sync'));
    fixture.ssh.emit('connection-event', connected('ssh-1'));
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    calls.length = 0;

    await fixture.registry.reattachHosts();

    expect(calls).toContain(`sync attach ${LOCAL_HOST_REF.id}`);
    await vi.waitFor(() => expect(calls).toHaveLength(8));
    for (const id of [LOCAL_HOST_REF.id, 'ssh-1']) {
      expect(calls.filter((call) => call.endsWith(` ${id}`))).toEqual([
        `sync detach ${id}`,
        `backfill detach ${id}`,
        `backfill attach ${id}`,
        `sync attach ${id}`,
      ]);
    }
    expect(fixture.registry.attachedHosts()).toHaveLength(2);
    await fixture.registry.dispose();
  });

  it('waits for the local host to be attached again, but not for remote ones', async () => {
    const fixture = createFixture();
    const local = deferred<void>();
    let blocking = false;
    fixture.registry.register({
      label: 'slow',
      attach: (host) => {
        if (!blocking) return;
        return host.type === 'local' ? local.promise : new Promise(() => {});
      },
      detach: vi.fn(),
    });
    fixture.ssh.emit('connection-event', connected('ssh-1'));
    await new Promise((resolve) => setImmediate(resolve));
    blocking = true;
    const done = vi.fn();

    const reattached = fixture.registry.reattachHosts().then(done);
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();

    local.resolve();
    await reattached;
    expect(done).toHaveBeenCalledOnce();
  });

  it('isolates participant failures and includes the participant label in the log', async () => {
    const fixture = createFixture();
    const healthyAttach = vi.fn();
    fixture.registry.register({
      label: 'broken',
      attach: () => {
        throw new Error('boom');
      },
      detach: vi.fn(),
    });
    fixture.registry.register({ label: 'healthy', attach: healthyAttach, detach: vi.fn() });

    fixture.ssh.emit('connection-event', connected('ssh-1'));

    await vi.waitFor(() => expect(healthyAttach).toHaveBeenCalledWith(hostRef('remote', 'ssh-1')));
    expect(fixture.logger.warn).toHaveBeenCalledWith(
      'Host attachment participant failed',
      expect.objectContaining({ participant: 'broken', operation: 'attach' })
    );
    await fixture.registry.dispose();
  });
});

function createFixture({ connectedIds = [] }: { connectedIds?: string[] } = {}) {
  const ssh = new EventEmitter();
  const connected = new Set(connectedIds);
  Object.assign(ssh, {
    isConnected: (connectionId: string) => connected.has(connectionId),
  });
  let invalidate = (_event: { connectionId: string; reason: 'connection-lost' }): void => {};
  const logger = { warn: vi.fn() };
  const registry = new HostAttachmentRegistry({
    hosts: {
      onReady(listener) {
        const ready = (event: { type: string; connectionId: string }) => {
          if (event.type === 'connected') listener(event.connectionId, {} as never);
        };
        ssh.on('connection-event', ready);
        for (const id of connected) listener(id, {} as never);
        return () => {
          ssh.off('connection-event', ready);
        };
      },
      onInvalidate(listener) {
        invalidate = listener as typeof invalidate;
        return () => {
          invalidate = () => {};
        };
      },
    },
    logger,
  });
  return {
    ssh,
    registry,
    logger,
    invalidate: (event: Parameters<typeof invalidate>[0]) => invalidate(event),
  };
}

function connected(connectionId: string) {
  return { type: 'connected', connectionId, proxy: {} };
}

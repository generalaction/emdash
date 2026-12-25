import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { err, ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { deferred } from '@emdash/shared/testing';
import { createLiveJobReplicaCache, LiveJobCancelledError } from '@emdash/wire/live';
import { encodeTopic, type LiveSource } from '@emdash/wire/rpc';
import { createTestWire } from '@emdash/wire/testing';
import { describe, expect, it, vi } from 'vitest';
import { agentsContract } from '../api';
import { createAgentsWireController } from './wire-controller';

const legacyOperations = vi.hoisted(() => ({
  list: vi.fn(async () => []),
}));

const remoteHost = hostRef('remote', 'ssh-1');
const noSettings = { getItem: async () => undefined, getAll: async () => ({}) } as never;

describe('createAgentsWireController', () => {
  it('carries override validation results and errors across Wire on the selected host', async () => {
    const resolved = {
      id: 'claude',
      command: 'wrapper',
      path: '/remote/wrapper',
      realpath: '/remote/wrapper',
      source: { kind: 'cli' as const, command: 'wrapper' },
    };
    const resolveInstallation = vi.fn(async () => ok(resolved));
    const failure = { type: 'invalid-selection' as const, id: 'claude', message: 'Not executable' };
    const setUsedInstallation = vi.fn(async () => err(failure));
    const hostDependencies = {};
    const controller = createAgentsWireController({
      providerSettings: noSettings,
      logger: noopLogger,
      operations: { resolveInstallation, setUsedInstallation } as never,
      runtimes: { client: async () => ok({ hostDependencies }) } as never,
    });
    const wire = createTestWire(agentsContract, controller);
    try {
      expect(
        await wire.client.resolveInstallation({
          host: remoteHost,
          id: 'claude',
          selection: { kind: 'cli', command: 'wrapper' },
        })
      ).toEqual(ok(resolved));
      expect(resolveInstallation).toHaveBeenCalledWith(
        'claude',
        { kind: 'cli', command: 'wrapper' },
        'ssh-1',
        hostDependencies
      );
      expect(
        await wire.client.setUsedInstallation({
          host: remoteHost,
          id: 'claude',
          selection: { kind: 'cli', command: 'wrapper' },
        })
      ).toEqual(err(failure));
    } finally {
      await wire.dispose();
    }
  });
  it('maps a remote HostRef to the existing SSH connection identity', async () => {
    const hostDependencies = {};
    const client = vi.fn(async () => ok({ hostDependencies }));
    const controller = createAgentsWireController({
      providerSettings: noSettings,
      logger: noopLogger,
      operations: legacyOperations as never,
      runtimes: { client } as never,
    });

    await expect(controller.call('list', { host: remoteHost })).resolves.toEqual(ok([]));

    expect(client).toHaveBeenCalledWith(remoteHost);
    expect(legacyOperations.list).toHaveBeenCalledWith('ssh-1', hostDependencies);
  });

  it('serves static agent metadata without resolving a host runtime', async () => {
    const metadata = [{ id: 'claude', name: 'Claude Code' }];
    const listMetadata = vi.fn(async () => metadata);
    const client = vi.fn(async () => ok({}));
    const controller = createAgentsWireController({
      providerSettings: noSettings,
      logger: noopLogger,
      operations: { listMetadata } as never,
      runtimes: { client } as never,
    });

    await expect(controller.call('listMetadata', undefined)).resolves.toEqual(metadata);

    expect(listMetadata).toHaveBeenCalledOnce();
    expect(client).not.toHaveBeenCalled();
  });

  it('routes login procedures by HostRef', async () => {
    const refreshAuthStatus = vi.fn(async () => ok({ kind: 'unknown' as const }));
    const startLogin = vi.fn(async () => ok(undefined));
    const client = vi.fn(async () => ok({ agentConfig: { refreshAuthStatus, startLogin } }));
    const controller = createAgentsWireController({
      providerSettings: noSettings,
      logger: noopLogger,
      operations: legacyOperations as never,
      runtimes: { client } as never,
    });

    await expect(
      controller.call('refreshAuthStatus', { host: remoteHost, providerId: 'claude' })
    ).resolves.toEqual(ok({ kind: 'unknown' }));
    await expect(
      controller.call('startLogin', {
        host: remoteHost,
        providerId: 'claude',
        methodId: 'browser',
        cols: 137,
        rows: 41,
      })
    ).resolves.toEqual(ok(undefined));

    expect(client).toHaveBeenNthCalledWith(1, remoteHost);
    expect(client).toHaveBeenNthCalledWith(2, remoteHost);
    expect(refreshAuthStatus).toHaveBeenCalledWith({ providerId: 'claude' }, {});
    expect(startLogin).toHaveBeenCalledWith(
      { providerId: 'claude', methodId: 'browser', cols: 137, rows: 41 },
      {}
    );
  });

  it('returns RuntimeResolveError from fallible login procedures', async () => {
    const resolveError = {
      type: 'host-unavailable' as const,
      host: remoteHost,
      reason: 'runtime-unavailable' as const,
      message: 'Remote runtime sessions are not enabled',
    };
    const controller = createAgentsWireController({
      providerSettings: noSettings,
      logger: noopLogger,
      operations: legacyOperations as never,
      runtimes: {
        client: async () => err(resolveError),
      } as never,
    });

    await expect(
      controller.call('startLogin', {
        host: remoteHost,
        providerId: 'claude',
        methodId: 'browser',
      })
    ).resolves.toEqual(err(resolveError));
  });

  it('returns RuntimeResolveError from installation status procedures', async () => {
    const resolveError = {
      type: 'host-unavailable' as const,
      host: remoteHost,
      reason: 'runtime-unavailable' as const,
      message: 'Remote runtime sessions are not enabled',
    };
    const controller = createAgentsWireController({
      providerSettings: noSettings,
      logger: noopLogger,
      operations: legacyOperations as never,
      runtimes: {
        client: async () => err(resolveError),
      } as never,
    });

    await expect(
      controller.call('listAgentInstallationStatus', { host: remoteHost })
    ).resolves.toEqual(err(resolveError));
  });

  it('forwards remote hook status', async () => {
    const status = {
      state: 'installed' as const,
      resolvedRoot: '/remote/home/.claude',
    };
    const hooksStatus = vi.fn(async () => status);
    const client = vi.fn(async () => ok({ agentConfig: { hooksStatus } }));
    const controller = createAgentsWireController({
      providerSettings: noSettings,
      logger: noopLogger,
      operations: legacyOperations as never,
      runtimes: { client } as never,
    });

    await expect(
      controller.call('hooksStatus', { host: remoteHost, providerId: 'claude' })
    ).resolves.toEqual(ok(status));
    expect(hooksStatus).toHaveBeenCalledWith({ providerId: 'claude' }, {});
  });

  it('forwards local hook status', async () => {
    const status = {
      state: 'pending-install' as const,
      resolvedRoot: '/home/user/.claude',
    };
    const hooksStatus = vi.fn(async () => status);
    const client = vi.fn(async () => ok({ agentConfig: { hooksStatus } }));
    const controller = createAgentsWireController({
      providerSettings: noSettings,
      logger: noopLogger,
      operations: legacyOperations as never,
      runtimes: { client } as never,
    });

    await expect(
      controller.call('hooksStatus', { host: LOCAL_HOST_REF, providerId: 'claude' })
    ).resolves.toEqual(ok(status));
    expect(hooksStatus).toHaveBeenCalledWith({ providerId: 'claude' }, {});
  });

  it('passes the active host dependency client to install operations', async () => {
    const hostDependencies = {};
    const status = { id: 'claude' };
    const install = vi.fn(async () => ok(status));
    const client = vi.fn(async () => ok({ hostDependencies }));
    const controller = createAgentsWireController({
      providerSettings: noSettings,
      logger: noopLogger,
      operations: { install } as never,
      runtimes: { client } as never,
    });
    const wire = createTestWire(agentsContract, controller);
    const jobs = createLiveJobReplicaCache(agentsContract.install, wire.client.install);
    const lease = await jobs.start({
      host: remoteHost,
      id: 'claude',
      method: 'curl',
      elevate: true,
    });
    const job = await lease.ready();

    await expect(job.result).resolves.toEqual(status);

    expect(client).toHaveBeenCalledWith(remoteHost);
    expect(install).toHaveBeenCalledWith(
      'claude',
      'ssh-1',
      'curl',
      true,
      hostDependencies,
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        progress: expect.any(Function),
      })
    );

    await lease.release();
    await jobs.dispose();
    await wire.dispose();
  });

  it('forwards live job cancellation to agent install operations', async () => {
    const receivedSignal = deferred<AbortSignal>();
    const install = vi.fn(async (_id, _connectionId, _method, _elevate, _manager, context) => {
      receivedSignal.resolve(context.signal);
      await new Promise<void>((resolve) =>
        context.signal.addEventListener('abort', () => resolve(), { once: true })
      );
      return err({ type: 'command-failed', message: 'cancelled', output: '' });
    });
    const controller = createAgentsWireController({
      providerSettings: noSettings,
      logger: noopLogger,
      operations: { install } as never,
      runtimes: {
        client: async () => ok({ hostDependencies: {} }),
      } as never,
    });
    const wire = createTestWire(agentsContract, controller);
    const jobs = createLiveJobReplicaCache(agentsContract.install, wire.client.install);
    const lease = await jobs.start({ host: remoteHost, id: 'claude' });
    const job = await lease.ready();
    const signal = await receivedSignal.promise;

    await job.cancel();

    expect(signal.aborted).toBe(true);
    await expect(job.result).rejects.toBeInstanceOf(LiveJobCancelledError);
    await lease.release();
    await jobs.dispose();
    await wire.dispose();
  });

  it('forwards login output without copying', async () => {
    const update = {
      generation: 1,
      sequence: 1,
      timestamp: 1,
      data: { baseOffset: 0, append: 'login output' },
    };
    const source = loginSource(update);
    const asLiveSource = vi.fn(() => source);
    const handle = vi.fn(() => ({ asLiveSource }));
    const client = vi.fn(async () => ok({ agentConfig: { loginOutput: { handle } } }));
    const controller = createAgentsWireController({
      providerSettings: noSettings,
      logger: noopLogger,
      operations: legacyOperations as never,
      runtimes: { client } as never,
    });
    const key = { host: remoteHost, providerId: 'claude' };
    const lease = controller.acquireLive(encodeTopic(agentsContract.loginOutput.id, key));

    const output = await lease?.ready();
    const received: unknown[] = [];
    const unsubscribe = await output?.subscribe((next) => received.push(next));

    expect(client).toHaveBeenCalledWith(remoteHost);
    expect(handle).toHaveBeenCalledWith({ providerId: 'claude' });
    expect(asLiveSource).toHaveBeenCalledOnce();
    expect(received[0]).toBe(update);

    unsubscribe?.();
    await lease?.release();
  });

  describe('updateSettings', () => {
    type Config = { env?: Record<string, string> };

    /** Stores like the settings service: reads the record of all agents, then writes it back. */
    function setup(options: { beforeWrite?: () => Promise<void>; hangHostRefresh?: boolean } = {}) {
      let record: Record<string, Config> = {};
      let { beforeWrite } = options;
      const updateSettings = async (id: string, config: Config) => {
        const next = { ...record, [id]: config };
        const wait = beforeWrite;
        beforeWrite = undefined;
        await wait?.();
        record = next;
      };
      const invalidateAuthStatus = vi.fn(() =>
        options.hangHostRefresh ? new Promise<void>(() => {}) : Promise.resolve()
      );
      const controller = createAgentsWireController({
        providerSettings: {
          getItem: async (id: string) => record[id],
          getAll: async () => record,
        } as never,
        logger: noopLogger,
        operations: { updateSettings } as never,
        runtimes: {
          client: async () =>
            ok({ agentConfig: { invalidateAuthStatus, refreshMcpServers: async () => {} } }),
        } as never,
      });
      const save = (id: string, key: string) =>
        controller.call('updateSettings', { host: remoteHost, id, config: { env: { KEY: key } } });
      return { save, invalidateAuthStatus, stored: (id: string) => record[id]?.env?.KEY };
    }

    const nextTask = () => new Promise<void>((resolve) => setImmediate(resolve));

    it('ends with the newer value when two saves overlap', async () => {
      const slowWrite = deferred<void>();
      const { save, stored } = setup({ beforeWrite: () => slowWrite.promise });

      const saves = [save('claude', 'older'), save('claude', 'newer')];
      await nextTask();
      slowWrite.resolve();
      await Promise.all(saves);

      expect(stored('claude')).toBe('newer');
    });

    it('keeps both values when two agents are saved at once', async () => {
      const slowWrite = deferred<void>();
      const { save, stored } = setup({ beforeWrite: () => slowWrite.promise });

      const saves = [save('claude', 'one'), save('codex', 'two')];
      await nextTask();
      slowWrite.resolve();
      await Promise.all(saves);

      expect([stored('claude'), stored('codex')]).toEqual(['one', 'two']);
    });

    it('stores the next save while the host refresh of the previous one never settles', async () => {
      const { save, stored, invalidateAuthStatus } = setup({ hangHostRefresh: true });

      void save('claude', 'older');
      await vi.waitFor(() => expect(invalidateAuthStatus).toHaveBeenCalledOnce());
      void save('claude', 'newer');

      await vi.waitFor(() => expect(stored('claude')).toBe('newer'));
    });
  });
});

function loginSource(update: unknown): LiveSource {
  return {
    snapshot: async () => ({
      generation: 1,
      sequence: 0,
      timestamp: 0,
      data: { baseOffset: 0, text: '', truncated: false },
    }),
    subscribe: (callback) => {
      callback(update as never);
      return () => {};
    },
  };
}

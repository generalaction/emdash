import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { AgentConfigList } from '@emdash/core/runtimes/agent-config/api';
import type * as WireLiveModule from '@emdash/wire/live';
import type * as WireStateModule from '@emdash/wire/state';
import { cell, flushStateTurn, type Cell } from '@emdash/wire/state';
import { reaction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AcpAuthLoginBinding } from '@core/features/agents/api/browser/auth-login-binding';

const runtimeClient = vi.hoisted(() => ({
  current: undefined as unknown,
}));
let list: Cell<AgentConfigList>;

vi.mock('@core/features/agents/api/browser/client', () => ({
  getAgentsClient: () => Promise.resolve(runtimeClient.current),
}));

vi.mock('@emdash/wire/state', async (importOriginal) => {
  const actual = await importOriginal<typeof WireStateModule>();
  return {
    ...actual,
    remote: () => () => ({ states: { list } }),
  };
});

vi.mock('@emdash/wire/live', async (importOriginal) => {
  const actual = await importOriginal<typeof WireLiveModule>();
  return {
    ...actual,
    ReplicaLog: class {
      readonly ready = Promise.resolve();
      readonly dispose = vi.fn(async () => {});
    },
  };
});

describe('AcpAuthLoginBinding', () => {
  beforeEach(() => {
    runtimeClient.current = createClient();
    list = cell<AgentConfigList>({});
  });

  it('tracks the selected provider until disposal, with a stable fallback while absent', async () => {
    const binding = await AcpAuthLoginBinding.create(createArgs());
    const changed = vi.fn();
    const stop = reaction(() => binding.status.current(), changed);
    try {
      const auth = { status: { kind: 'unauthenticated' }, login: null } as const;
      list.set({ other: { providerId: 'other', name: 'Other', auth } });
      flushStateTurn();
      expect(changed).not.toHaveBeenCalled();

      list.set({ provider: { providerId: 'provider', name: 'Provider', auth } });
      flushStateTurn();
      expect(changed).toHaveBeenCalledOnce();
      expect(binding.status.current()).toBe(auth);

      await binding.dispose();
      list.set({});
      flushStateTurn();
      expect(binding.status.current()).toBe(auth);
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      stop();
      await binding.dispose();
    }
  });

  it('routes login calls through the explicit host', async () => {
    const client = runtimeClient.current as ReturnType<typeof createClient>;
    const binding = await AcpAuthLoginBinding.create(createArgs());

    expect(client.startLogin).toHaveBeenCalledWith(
      {
        host: LOCAL_HOST_REF,
        providerId: 'provider',
        methodId: 'browser',
      },
      expect.anything()
    );
    expect(client.loginOutput.handle).toHaveBeenCalledWith({
      host: LOCAL_HOST_REF,
      providerId: 'provider',
    });
    await binding.dispose();
  });

  it('passes the measured initial grid through startLogin', async () => {
    const client = runtimeClient.current as ReturnType<typeof createClient>;
    const binding = await AcpAuthLoginBinding.create({
      ...createArgs(),
      initialDims: { cols: 137, rows: 41 },
    });

    expect(client.startLogin).toHaveBeenCalledWith(
      {
        host: LOCAL_HOST_REF,
        providerId: 'provider',
        methodId: 'browser',
        cols: 137,
        rows: 41,
      },
      expect.anything()
    );
    await binding.dispose();
  });

  it('cancels login once during idempotent disposal', async () => {
    const client = runtimeClient.current as ReturnType<typeof createClient>;
    const binding = await AcpAuthLoginBinding.create(createArgs());

    await Promise.all([binding.dispose(), binding.dispose()]);

    expect(client.cancelLogin).toHaveBeenCalledTimes(1);
    expect(client.cancelLogin).toHaveBeenCalledWith({
      host: LOCAL_HOST_REF,
      providerId: 'provider',
    });
  });

  it('cancels the login when startLogin throws client-side', async () => {
    // A client-side failure (e.g. response validation) after the server
    // already started the login must not leak a running login PTY.
    const client = runtimeClient.current as ReturnType<typeof createClient>;
    client.startLogin.mockRejectedValue(new Error('client-side validation failed'));

    await expect(AcpAuthLoginBinding.create(createArgs())).rejects.toThrow(
      'client-side validation failed'
    );

    expect(client.cancelLogin).toHaveBeenCalledTimes(1);
    expect(client.cancelLogin).toHaveBeenCalledWith({
      host: LOCAL_HOST_REF,
      providerId: 'provider',
    });
  });

  it('honors dispose(false) without cancelling the login', async () => {
    const client = runtimeClient.current as ReturnType<typeof createClient>;
    const binding = await AcpAuthLoginBinding.create(createArgs());

    await binding.dispose(false);

    expect(client.cancelLogin).not.toHaveBeenCalled();
  });

  it.each([
    { earlier: 'failed with exit 1', exit: { exitCode: 1, signal: null } },
    { earlier: 'still running', exit: null },
  ])('never adopts a login record published before it subscribed ($earlier)', async ({ exit }) => {
    // The user retries while an earlier login's record is still published on the host.
    const earlier = { methodId: 'browser', startedAt: 1, pendingUrl: null, exit };
    const ours = { ...earlier, startedAt: 2, exit: null };
    const publish = (auth: AuthState) => {
      list.set({ provider: { providerId: 'provider', name: 'Provider', auth } });
      flushStateTurn();
    };
    publish({ status: { kind: 'unauthenticated' }, login: earlier });
    const client = runtimeClient.current as ReturnType<typeof createClient>;
    client.startLogin.mockImplementation(async () => {
      // Before our record appears, an invalidation republishes the earlier record and a probe
      // then reports signed in, which clears it.
      publish({ status: { kind: 'unknown' }, login: { ...earlier } });
      publish({ status: { kind: 'authenticated' }, login: null });
      publish({ status: { kind: 'authenticated' }, login: ours });
      return { success: true, data: undefined };
    });
    const binding = await AcpAuthLoginBinding.create(createArgs());
    try {
      expect(binding.status.loginSucceeded()).toBe(false);
      publish({ status: { kind: 'authenticated' }, login: { ...ours, exit: OK_EXIT } });
      expect(binding.status.loginSucceeded()).toBe(false);
      publish({ status: { kind: 'authenticated' }, login: null });
      expect(binding.status.loginSucceeded()).toBe(true);
    } finally {
      await binding.dispose();
    }
  });

  it('keeps resize latest-wins by cancelling the previous resize run', async () => {
    const client = runtimeClient.current as ReturnType<typeof createClient>;
    const signals: AbortSignal[] = [];
    client.resizeLogin.mockImplementation((_input: unknown, meta?: RpcMeta) => {
      if (!meta) throw new Error('Expected resize metadata');
      signals.push(meta.signal as AbortSignal);
      return new Promise<{ success: boolean; data: undefined }>((resolve, reject) => {
        meta.signal?.addEventListener('abort', () => reject(meta.signal?.reason), { once: true });
        if (signals.length === 2) resolve({ success: true, data: undefined });
      });
    });
    const binding = await AcpAuthLoginBinding.create(createArgs());

    binding.resize(80, 24);
    await Promise.resolve();
    binding.resize(120, 40);
    await Promise.resolve();

    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    await binding.dispose();
  });
});

function createArgs(): Parameters<typeof AcpAuthLoginBinding.create>[0] {
  return {
    host: LOCAL_HOST_REF,
    providerId: 'provider',
    methodId: 'browser',
    terminal: {
      reset: vi.fn(),
      write: vi.fn(),
    },
  };
}

function createClient() {
  return {
    startLogin: vi.fn(async (_input: unknown, _meta?: RpcMeta) => ({
      success: true,
      data: undefined,
    })),
    cancelLogin: vi.fn(async (_input: unknown) => ({ success: true, data: undefined })),
    sendLoginInput: vi.fn(async (_input: unknown, _meta?: RpcMeta) => ({
      success: true,
      data: undefined,
    })),
    resizeLogin: vi.fn(async (_input: unknown, _meta?: RpcMeta) => ({
      success: true,
      data: undefined,
    })),
    markUrlHandled: vi.fn(async (_input: unknown, _meta?: RpcMeta) => ({
      success: true,
      data: undefined,
    })),
    auth: {
      state: vi.fn(() => ({})),
    },
    loginOutput: {
      handle: vi.fn(() => ({})),
    },
  };
}

type AuthState = AgentConfigList[string]['auth'];
const OK_EXIT = { exitCode: 0, signal: null };

type RpcMeta = {
  signal?: AbortSignal;
};

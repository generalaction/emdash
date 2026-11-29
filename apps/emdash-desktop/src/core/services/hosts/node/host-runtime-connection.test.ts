import { createScope, type Scope } from '@emdash/shared/concurrency';
import { systemClock } from '@emdash/shared/scheduling';
import { client } from '@emdash/wire/rpc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostRuntimeConnection } from './host-runtime-connection';
import { createFaultPeer, peerContract } from './testing/connection-supervisor-fixture';

const target = { kind: 'ssh' as const, sshConnectionId: 'test', socketPath: '/workspace.sock' };

describe('HostRuntimeConnection', () => {
  let scope: Scope;
  let peer: ReturnType<typeof createFaultPeer>;
  let runtime: HostRuntimeConnection;
  let afterMessage: (() => void) | undefined;
  const activityListeners = new Set<() => void>();
  const emitActivity = () => {
    for (const listener of activityListeners) listener();
  };
  const onDisconnect = vi.fn();
  const onRequestTimeout = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    onDisconnect.mockClear();
    onRequestTimeout.mockClear();
    afterMessage = undefined;
    activityListeners.clear();
    scope = createScope({ label: 'runtime-connection-test' });
    peer = createFaultPeer();
    runtime = new HostRuntimeConnection({
      scope,
      clock: systemClock,
      open: async () => {
        const transport = await peer.openTransport();
        return {
          ...transport,
          onMessage: (listener) =>
            transport.onMessage((message) => {
              listener(message);
              afterMessage?.();
            }),
          onActivity: (listener) => {
            activityListeners.add(listener);
            return () => activityListeners.delete(listener);
          },
        };
      },
      openTimeoutMs: 100,
      initializeTimeoutMs: 100,
      healthTimeoutMs: 50,
      onDisconnect,
      onRequestTimeout,
    });
  });

  afterEach(async () => {
    try {
      afterMessage = undefined;
      await scope.dispose();
      await peer.dispose();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the logical connection and client while replacing the initialized transport', async () => {
    const connection = runtime.connection;
    const client = runtime.client;
    const attempt = scope.child('attempt');
    await runtime.establish(target, attempt.signal);
    await attempt.dispose();
    expect(runtime.connected).toBe(true);
    expect(runtime.currentHandshake?.server.daemonId).toBe('daemon-1');
    await runtime.probe(scope.signal);
    const first = peer.current;
    const generation = runtime.generation;
    runtime.detach();
    expect(first.closed).toBe(true);
    expect(runtime.currentHandshake).toBeUndefined();
    await expect(client.health(undefined)).rejects.toMatchObject({ code: 'DISCONNECTED' });
    peer.setDaemonId('daemon-2');
    await runtime.establish(target, scope.signal);
    expect(runtime.connection).toBe(connection);
    expect(runtime.client).toBe(client);
    expect(runtime.generation).toBeGreaterThan(generation);
    expect(runtime.currentHandshake?.server.daemonId).toBe('daemon-2');
    runtime.detach(generation);
    expect(runtime.connected).toBe(true);
    await expect(client.health(undefined)).resolves.toMatchObject({ status: 'ok' });
  });

  it.each(['open', 'initialize'] as const)(
    'bounds %s and disposes late resources without retrying',
    async (phase) => {
      const release = phase === 'open' ? peer.stallOpen() : peer.stallInitialize();
      const rejected = expect(runtime.establish(target, scope.signal)).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(101);
      await rejected;
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.connected).toBe(false);
      expect(peer.current.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(peer.opens).toBe(1);
    }
  );

  describe.each(['open', 'initialize'] as const)('pending %s', (phase) => {
    it.each(['caller', 'detach', 'dispose'] as const)('is revoked by %s', async (cause) => {
      const release = phase === 'open' ? peer.stallOpen() : peer.stallInitialize();
      const caller = new AbortController();
      const rejected = expect(runtime.establish(target, caller.signal)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(0);
      if (cause === 'caller') caller.abort();
      else if (cause === 'detach') runtime.detach();
      else await runtime.dispose();
      await rejected;
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(peer.current.closed).toBe(true);
      expect(runtime.connected).toBe(false);
      expect(runtime.currentHandshake).toBeUndefined();
    });
  });

  it('does not install an older attempt after a newer attempt succeeds', async () => {
    const release = peer.stallInitialize();
    const stale = expect(runtime.establish(target, scope.signal)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    const old = peer.current;
    release();
    peer.setDaemonId('daemon-2');
    await runtime.establish(target, scope.signal);
    await stale;
    expect(old.closed).toBe(true);
    expect(runtime.currentHandshake?.server.daemonId).toBe('daemon-2');
  });

  it('rejects health success if its transport was detached before the continuation runs', async () => {
    await runtime.establish(target, scope.signal);
    // Deliver success, then revoke the physical generation before its promise resumes.
    afterMessage = () => {
      afterMessage = undefined;
      queueMicrotask(() => runtime.detach());
    };
    await expect(runtime.probe(scope.signal)).rejects.toThrow('Superseded health response');
    expect(onDisconnect).toHaveBeenCalledOnce();
  });

  const budgets = { silenceBudgetMs: 200, unansweredBudgetMs: 400 };

  it('reports a missed health deadline as an unanswered sample, not a failure', async () => {
    await runtime.establish(target, scope.signal);
    const releaseHealth = peer.stallHealth();
    const probe = runtime.probe(scope.signal);
    await vi.advanceTimersByTimeAsync(51);
    await expect(probe).resolves.toBe('unanswered');
    releaseHealth();
    await expect(runtime.probe(scope.signal)).resolves.toBe('answered');
  });

  it('holds a slow reply behind other traffic as pending, not silent', async () => {
    // A busy host streams megabytes after each reconnect; the health reply queues behind that
    // ordered traffic. Bytes still arriving keep the channel alive within the budgets.
    await runtime.establish(target, scope.signal);
    const releaseHealth = peer.stallHealth();
    const probe = runtime.probe(scope.signal);
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(25);
      emitActivity();
    }
    await expect(probe).resolves.toBe('unanswered');
    expect(runtime.liveness(budgets)).toMatchObject({ kind: 'pending' });
    releaseHealth();
  });

  it('judges silence and unanswered time only from requests awaiting an answer', async () => {
    await runtime.establish(target, scope.signal);
    // Nothing requested: no amount of quiet counts against the channel.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runtime.liveness(budgets)).toEqual({ kind: 'idle' });

    const releaseHealth = peer.stallHealth();
    void runtime.probe(scope.signal);
    await vi.advanceTimersByTimeAsync(201);
    expect(runtime.liveness(budgets)).toMatchObject({ kind: 'silent' });

    // Bytes keep it from being silent, but cannot answer the request.
    for (let i = 0; i < 4; i++) {
      emitActivity();
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(runtime.liveness(budgets)).toMatchObject({ kind: 'unanswered' });

    // An answer to any outstanding request restarts the streak for what is still outstanding.
    await client(peerContract, runtime.connection).increment();
    expect(runtime.liveness(budgets)).toMatchObject({ kind: 'pending', unansweredForMs: 0 });
    // The streak ends when nothing is outstanding.
    releaseHealth();
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.liveness(budgets)).toEqual({ kind: 'idle' });
  });

  it('keeps one health request outstanding across unanswered samples until it is answered', async () => {
    await runtime.establish(target, scope.signal);
    const healthRequests = () => peer.current.requestIds.length;
    const before = healthRequests();
    const releaseHealth = peer.stallHealth();
    await expect(
      (async () => {
        const first = runtime.probe(scope.signal);
        await vi.advanceTimersByTimeAsync(51);
        return first;
      })()
    ).resolves.toBe('unanswered');
    // Still outstanding after its sample deadline: nothing was withdrawn.
    expect(runtime.liveness(budgets)).toMatchObject({ kind: 'pending', unansweredForMs: 51 });
    const second = runtime.probe(scope.signal);
    await vi.advanceTimersByTimeAsync(51);
    await expect(second).resolves.toBe('unanswered');
    // The second sample waited for the same request instead of sending another.
    expect(healthRequests() - before).toBe(1);
    expect(runtime.liveness(budgets)).toMatchObject({ kind: 'pending', unansweredForMs: 102 });
    // Its late answer is still an answer: the request was outstanding on this channel.
    releaseHealth();
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.liveness(budgets)).toEqual({ kind: 'idle' });
  });

  it.each(['timeout', 'cancel'] as const)(
    'ends the streak when the only outstanding call is withdrawn by %s',
    async (withdrawal) => {
      await runtime.establish(target, scope.signal);
      const caller = new AbortController();
      const call = client(peerContract, runtime.connection).hang(undefined, {
        timeoutMs: withdrawal === 'timeout' ? 100 : 0,
        signal: caller.signal,
      });
      const rejected = expect(call).rejects.toMatchObject({
        code: withdrawal === 'timeout' ? 'TIMEOUT' : 'CANCELLED',
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(runtime.liveness(budgets)).toMatchObject({ kind: 'pending', unansweredForMs: 50 });
      if (withdrawal === 'cancel') caller.abort();
      await vi.advanceTimersByTimeAsync(51);
      await rejected;
      // Nothing awaits an answer any more, so nothing counts against the channel...
      expect(runtime.liveness(budgets)).toEqual({ kind: 'idle' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runtime.liveness(budgets)).toEqual({ kind: 'idle' });
      // ...and the next request is measured from when it was sent, not from the withdrawn one.
      const releaseHealth = peer.stallHealth();
      void runtime.probe(scope.signal).catch(() => {});
      await vi.advanceTimersByTimeAsync(20);
      expect(runtime.liveness(budgets)).toMatchObject({ kind: 'pending', unansweredForMs: 20 });
      releaseHealth();
    }
  );

  it('does not count a late result for a timed-out request as an answer', async () => {
    await runtime.establish(target, scope.signal);
    // A result the stream delivers after its request already timed out.
    const first = peer.current;
    const calls = client(peerContract, runtime.connection);
    const seen = first.requestIds.length;
    const timedOut = calls.increment(undefined, { timeoutMs: 10 });
    // The request reached the peer synchronously; hold back its reply.
    first.holdRepliesFor(first.requestIds.slice(seen));
    await vi.advanceTimersByTimeAsync(0);
    const rejected = expect(timedOut).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(11);
    await rejected;

    const releaseHealth = peer.stallHealth();
    void runtime.probe(scope.signal).catch(() => {});
    await vi.advanceTimersByTimeAsync(100);
    expect(first.flushHeldReply()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    // Bytes arrived, but the outstanding health request is still unanswered.
    expect(runtime.liveness(budgets)).toMatchObject({
      kind: 'pending',
      silentForMs: 0,
      unansweredForMs: 100,
    });
    releaseHealth();
  });

  it('stops earlier bytes vouching once marked uncertain, discounting only suspended time', async () => {
    await runtime.establish(target, scope.signal);
    const releaseHealth = peer.stallHealth();
    void runtime.probe(scope.signal).catch(() => {});
    await vi.advanceTimersByTimeAsync(150);
    // Resume after a 100 ms suspend that the clock counted.
    runtime.markEvidenceUncertain(100);
    expect(runtime.heardSinceUncertain).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    // 300 ms since the request; only the suspended 100 ms is taken off. Silence counts from the
    // uncertainty floor, since nothing has been heard after it.
    expect(runtime.liveness(budgets)).toMatchObject({
      kind: 'pending',
      unansweredForMs: 200,
      silentForMs: 150,
    });
    // A resume without a suspend discounts nothing, however often it happens.
    runtime.markEvidenceUncertain();
    runtime.markEvidenceUncertain();
    expect(runtime.liveness(budgets)).toMatchObject({ unansweredForMs: 200 });
    emitActivity();
    expect(runtime.heardSinceUncertain).toBe(true);
    releaseHealth();
  });

  it('keeps evidence per physical transport and releases its listeners on detach', async () => {
    await runtime.establish(target, scope.signal);
    const releaseHealth = peer.stallHealth();
    void runtime.probe(scope.signal);
    await vi.advanceTimersByTimeAsync(201);
    expect(runtime.liveness(budgets)).toMatchObject({ kind: 'silent' });
    expect(activityListeners.size).toBe(1);
    runtime.detach();
    expect(activityListeners.size).toBe(0);
    expect(runtime.liveness(budgets)).toBeUndefined();
    releaseHealth();
    await runtime.establish(target, scope.signal);
    expect(runtime.liveness(budgets)).toEqual({ kind: 'idle' });
  });

  it('reports RPC timeouts without deciding to replace or retry the connection', async () => {
    await runtime.establish(target, scope.signal);
    peer.current.dropReplies = true;
    const rejected = expect(
      runtime.client.health(undefined, { timeoutMs: 50 })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(51);
    await rejected;
    expect(onRequestTimeout).toHaveBeenCalledOnce();
    expect(runtime.connected).toBe(true);
    expect(peer.opens).toBe(1);
  });
});

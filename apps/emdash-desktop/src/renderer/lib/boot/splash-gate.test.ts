import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { raceSplashGate, waitForActiveProjectContext } from './splash-gate';

describe('raceSplashGate', () => {
  const answered = Promise.resolve();

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves ready when every condition settles before the deadline', async () => {
    let resolveSlow: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      resolveSlow = resolve;
    });

    const outcome = raceSplashGate([Promise.resolve(), slow], 3000, answered);

    await vi.advanceTimersByTimeAsync(1000);
    resolveSlow();
    await expect(outcome).resolves.toBe('ready');
  });

  it('resolves timeout when a condition is still pending at the deadline', async () => {
    const never = new Promise<void>(() => {});

    const outcome = raceSplashGate([Promise.resolve(), never], 3000, answered);

    await vi.advanceTimersByTimeAsync(3000);
    await expect(outcome).resolves.toBe('timeout');
  });

  it('counts a rejected condition as settled instead of holding the splash', async () => {
    const failed = Promise.reject(new Error('backend never came up'));

    const outcome = raceSplashGate([failed, Promise.resolve()], 3000, answered);

    await vi.advanceTimersByTimeAsync(0);
    await expect(outcome).resolves.toBe('ready');
  });

  it('resolves ready immediately with no conditions', async () => {
    const outcome = raceSplashGate([], 3000, answered);

    await vi.advanceTimersByTimeAsync(0);
    await expect(outcome).resolves.toBe('ready');
  });

  it('keeps the timeout outcome when conditions settle after the deadline', async () => {
    let resolveLate: () => void = () => {};
    const late = new Promise<void>((resolve) => {
      resolveLate = resolve;
    });

    const outcome = raceSplashGate([Promise.resolve(), late], 3000, answered);

    await vi.advanceTimersByTimeAsync(3000);
    resolveLate();
    await vi.advanceTimersByTimeAsync(0);
    await expect(outcome).resolves.toBe('timeout');
  });

  describe('while the backend is still starting', () => {
    // `backend.answered` is the first wire frame from main (desktopBackendAnswered): main sends
    // nothing until its controllers are registered. Conditions can settle before that on their
    // own, by a client-side wire timeout or a paused query, which must not lift the splash.
    function deferred() {
      let resolve: () => void = () => {};
      let reject: (error: Error) => void = () => {};
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    function settlesAt(ms: number, how: 'reject' | 'resolve'): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        setTimeout(() => (how === 'reject' ? reject(new Error('TIMEOUT')) : resolve()), ms);
      });
    }

    const clientTimeoutAt30s = () => settlesAt(30_000, 'reject');
    // TanStack Query pauses a failed query when the window is hidden or offline: isLoading flips.
    const queriesPausedAt31s = () => settlesAt(31_000, 'resolve');
    const never = () => new Promise<void>(() => {});

    function track(outcome: Promise<string>) {
      const state: { value?: string } = {};
      void outcome.then((value) => {
        state.value = value;
      });
      return state;
    }

    it('lifts as ready when the backend answers before the deadline', async () => {
      const backend = deferred();
      const gate = track(raceSplashGate([backend.promise], 3000, backend.promise));

      await vi.advanceTimersByTimeAsync(1500);
      expect(gate.value).toBeUndefined();
      backend.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.value).toBe('ready');
    });

    it('stays up through a 30 s client-side timeout, past the 60 s watchdog, while the backend is down', async () => {
      const backend = deferred();
      const gate = track(
        raceSplashGate([clientTimeoutAt30s(), backend.promise], 3000, backend.promise)
      );

      await vi.advanceTimersByTimeAsync(60_000);
      expect(gate.value).toBeUndefined();
      // Past the 127 s at which default query retries would have given up.
      await vi.advanceTimersByTimeAsync(80_000);
      expect(gate.value).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stays up when hidden or offline queries pause at 31 s, then lifts when the backend answers', async () => {
      const backend = deferred();
      const gate = track(
        raceSplashGate(
          [clientTimeoutAt30s(), queriesPausedAt31s(), backend.promise],
          3000,
          backend.promise
        )
      );

      await vi.advanceTimersByTimeAsync(36_999);
      expect(gate.value).toBeUndefined();
      backend.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.value).toBe('ready');
    });

    it('lifts as ready when a slow backend answers at 37 s', async () => {
      const backend = deferred();
      const gate = track(raceSplashGate([backend.promise, backend.promise], 3000, backend.promise));

      await vi.advanceTimersByTimeAsync(36_999);
      expect(gate.value).toBeUndefined();
      backend.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.value).toBe('ready');
    });

    it('stays up when every condition fails without a backend answer (failure: recovery replaces the window)', async () => {
      const backend = deferred();
      const disconnected = deferred();
      const gate = track(raceSplashGate([disconnected.promise], 3000, backend.promise));

      disconnected.reject(new Error('DISCONNECTED'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(gate.value).toBeUndefined();
    });

    it('still bounds a condition that stalls on a healthy backend', async () => {
      const backend = deferred();
      const gate = track(raceSplashGate([backend.promise, never()], 3000, backend.promise));

      await vi.advanceTimersByTimeAsync(20_000);
      backend.resolve();
      await vi.advanceTimersByTimeAsync(2999);
      expect(gate.value).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(gate.value).toBe('timeout');
    });

    it('still bounds every condition stalling once the backend has answered other traffic', async () => {
      const backend = deferred();
      const gate = track(raceSplashGate([never(), never(), never()], 3000, backend.promise));

      await vi.advanceTimersByTimeAsync(20_000);
      backend.resolve();
      await vi.advanceTimersByTimeAsync(3000);
      expect(gate.value).toBe('timeout');
    });

    it('keeps the splash while a starved renderer is still progressing after the answer', async () => {
      // Measured at 0.5 core: projects 2.8 s after the answer, mementos 0.5 s later, queries after.
      const backend = deferred();
      const gate = track(
        raceSplashGate(
          [
            settlesAt(38_800, 'resolve'),
            settlesAt(39_300, 'resolve'),
            settlesAt(41_500, 'resolve'),
          ],
          3000,
          backend.promise
        )
      );

      await vi.advanceTimersByTimeAsync(36_000);
      backend.resolve();
      await vi.advanceTimersByTimeAsync(5499);
      expect(gate.value).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(gate.value).toBe('ready');
    });

    it('times out 3 s after the last progress when a condition stalls', async () => {
      const backend = deferred();
      const gate = track(
        raceSplashGate([settlesAt(38_000, 'resolve'), never()], 3000, backend.promise)
      );

      await vi.advanceTimersByTimeAsync(36_000);
      backend.resolve();
      await vi.advanceTimersByTimeAsync(4999);
      expect(gate.value).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(gate.value).toBe('timeout');
    });
  });
});

describe('waitForActiveProjectContext', () => {
  it('settles after desktop context hydration without waiting for Host attachment', async () => {
    const hydrateProjectContext = vi.fn().mockResolvedValue(undefined);

    await expect(
      waitForActiveProjectContext({
        navigationRestored: Promise.resolve(),
        projectsLoaded: Promise.resolve(),
        activeProjectId: () => 'project-id',
        hydrateProjectContext,
      })
    ).resolves.toBeUndefined();

    expect(hydrateProjectContext).toHaveBeenCalledWith('project-id');
  });
});

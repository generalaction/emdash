import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { raceSplashGate, waitForActiveProjectContext } from './splash-gate';

describe('raceSplashGate', () => {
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

    const outcome = raceSplashGate([Promise.resolve(), slow], 3000);

    await vi.advanceTimersByTimeAsync(1000);
    resolveSlow();
    await expect(outcome).resolves.toBe('ready');
  });

  it('resolves timeout when a condition is still pending at the deadline', async () => {
    const never = new Promise<void>(() => {});

    const outcome = raceSplashGate([Promise.resolve(), never], 3000);

    await vi.advanceTimersByTimeAsync(3000);
    await expect(outcome).resolves.toBe('timeout');
  });

  it('counts a rejected condition as settled instead of holding the splash', async () => {
    const failed = Promise.reject(new Error('backend never came up'));

    const outcome = raceSplashGate([failed, Promise.resolve()], 3000);

    await vi.advanceTimersByTimeAsync(0);
    await expect(outcome).resolves.toBe('ready');
  });

  it('resolves ready immediately with no conditions', async () => {
    const outcome = raceSplashGate([], 3000);

    await vi.advanceTimersByTimeAsync(0);
    await expect(outcome).resolves.toBe('ready');
  });

  it('keeps the timeout outcome when conditions settle after the deadline', async () => {
    let resolveLate: () => void = () => {};
    const late = new Promise<void>((resolve) => {
      resolveLate = resolve;
    });

    const outcome = raceSplashGate([Promise.resolve(), late], 3000);

    await vi.advanceTimersByTimeAsync(3000);
    resolveLate();
    await vi.advanceTimersByTimeAsync(0);
    await expect(outcome).resolves.toBe('timeout');
  });

  describe('while the backend is still starting', () => {
    // Each gate condition is a wire read that queues until the backend
    // registers its controllers; `backendAnswers` stands in for that moment.
    function backendBoot() {
      let answer: () => void = () => {};
      let fail: (error: Error) => void = () => {};
      const backendAnswers = new Promise<void>((resolve, reject) => {
        answer = resolve;
        fail = reject;
      });
      return { backendAnswers, answer, fail };
    }

    function track(outcome: Promise<string>) {
      const state: { value?: string } = {};
      void outcome.then((value) => {
        state.value = value;
      });
      return state;
    }

    it('lifts as ready when the backend answers before the deadline', async () => {
      const boot = backendBoot();
      const gate = track(raceSplashGate([boot.backendAnswers, boot.backendAnswers], 3000));

      await vi.advanceTimersByTimeAsync(1500);
      expect(gate.value).toBeUndefined();
      boot.answer();
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.value).toBe('ready');
    });

    it('keeps the splash up until a slow backend answers at 20 s, then lifts as ready', async () => {
      const boot = backendBoot();
      const gate = track(raceSplashGate([boot.backendAnswers, boot.backendAnswers], 3000));

      await vi.advanceTimersByTimeAsync(19_999);
      expect(gate.value).toBeUndefined();
      boot.answer();
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.value).toBe('ready');
    });

    it('keeps the splash up until a backend failure, then lifts', async () => {
      const boot = backendBoot();
      const gate = track(raceSplashGate([boot.backendAnswers, appQueriesPending()], 3000));

      await vi.advanceTimersByTimeAsync(20_000);
      expect(gate.value).toBeUndefined();
      boot.fail(new Error('backend failed to start'));
      // The failed read starts the deadline; the other condition never settles.
      await vi.advanceTimersByTimeAsync(2999);
      expect(gate.value).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(gate.value).toBe('timeout');
    });

    it('never lifts while the backend hangs, so the watchdog escape hatch stays visible', async () => {
      const boot = backendBoot();
      const gate = track(raceSplashGate([boot.backendAnswers, boot.backendAnswers], 3000));

      // Past the 60 s boot watchdog that reveals "taking longer than expected".
      await vi.advanceTimersByTimeAsync(120_000);
      expect(gate.value).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('still bounds a condition that hangs after the backend answered', async () => {
      const boot = backendBoot();
      const gate = track(raceSplashGate([boot.backendAnswers, appQueriesPending()], 3000));

      await vi.advanceTimersByTimeAsync(20_000);
      boot.answer();
      await vi.advanceTimersByTimeAsync(2999);
      expect(gate.value).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(gate.value).toBe('timeout');
    });

    function appQueriesPending(): Promise<void> {
      return new Promise<void>(() => {});
    }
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

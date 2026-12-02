import { createScope } from '@emdash/shared/concurrency';
import { observe, remote } from '@emdash/wire/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFaultPeer,
  createSupervisorDriver,
  peerContract,
  resourceClient,
} from './testing/connection-supervisor-fixture';

// Issue #3452: how much silence and how much unanswered traffic a Host channel tolerates.
// Defaults: 15 s health interval, 5 s sample deadline, 30 s silence, 60 s unanswered.

describe('Host connection liveness budgets', () => {
  let peer: ReturnType<typeof createFaultPeer>;
  let driver: ReturnType<typeof createSupervisorDriver>;
  let sshConnected: boolean;
  let sshProbeFails: boolean;
  /** While set, SSH probes wait for it before answering. */
  let sshProbeGate: Promise<void> | undefined;
  /** While set, SSH cannot be established (the link is down). */
  let sshDown: boolean;
  const sshAttempts: number[] = [];
  const reset = vi.fn(() => {
    sshConnected = false;
  });
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const infoMessages = () => logger.info.mock.calls.map(([message]) => message);
  const warnMessagesWithin = () => logger.warn.mock.calls.map(([message]) => message);

  beforeEach(async () => {
    vi.useFakeTimers();
    reset.mockClear();
    logger.warn.mockClear();
    logger.info.mockClear();
    logger.debug.mockClear();
    sshConnected = true;
    sshProbeFails = false;
    sshProbeGate = undefined;
    sshDown = false;
    sshAttempts.length = 0;
    peer = createFaultPeer();
    driver = createSupervisorDriver(peer, {
      logger,
      ssh: {
        connected: () => sshConnected,
        establish: async () => {
          sshAttempts.push(performance.now());
          if (sshDown) throw new Error('Network unreachable');
          sshConnected = true;
        },
        reset,
        probe: async () => {
          if (sshProbeGate) await sshProbeGate;
          if (sshProbeFails) throw new Error('SSH path is blackholed');
        },
      },
    });
    await driver.connect();
  });

  afterEach(async () => {
    try {
      const disposing = driver.dispose();
      await peer.dispose();
      await vi.advanceTimersByTimeAsync(0);
      await disposing;
    } finally {
      vi.useRealTimers();
    }
  });

  /** Keeps a live model attached and pushes an update every second for `seconds`. */
  let pushed = 0;
  async function streamUpdates(seconds: number, onSecond?: (second: number) => void) {
    for (let second = 1; second <= seconds; second += 1) {
      peer.observation.set((pushed += 1));
      await vi.advanceTimersByTimeAsync(1_000);
      onSecond?.(second);
    }
  }

  /** A subscribed live model, so the peer pushes every update to the desktop. */
  async function attachObservation() {
    const attachment = await driver.getAttachment();
    const model = remote(peerContract.observation, resourceClient(attachment).observation);
    const value = model(undefined).states.value;
    const scope = createScope({ label: 'liveness-observer' });
    observe(value, () => {}, { scope });
    await value.refresh();
    return {
      async dispose() {
        await scope.dispose();
        await model.dispose();
      },
    };
  }

  it.each([4, 8, 12, 20])('stays ready through a %i s total stall', async (seconds) => {
    // Stall both directions right as a health sample is sent. Like TCP, the stall delays the
    // sample and its reply; nothing is lost.
    await vi.advanceTimersByTimeAsync(14_999);
    peer.current.stall();
    for (let elapsed = 0; elapsed < seconds * 1_000; elapsed += 500) {
      await vi.advanceTimersByTimeAsync(500);
      expect(driver.state.kind).toBe('ready');
    }
    peer.current.unstall();
    await vi.advanceTimersByTimeAsync(5_001);
    expect(driver.state).toEqual({ kind: 'ready', generation: expect.any(Number) });
    // Well past every budget: the delayed sample was answered and nothing is left outstanding.
    await vi.advanceTimersByTimeAsync(120_000);

    expect(driver.state.kind).toBe('ready');
    expect(peer.opens).toBe(1);
    expect(reset).not.toHaveBeenCalled();
  });

  describe('with the wall clock stepped backwards', () => {
    // The supervisor's default clock is monotonic. Fake timers advance it (`performance.now()`);
    // `setSystemTime` moves only the wall clock, as an NTP or manual correction would.
    const stepWallClockBack = () => vi.setSystemTime(Date.now() - 3_600_000);

    it('still re-initializes a server that streams but answers nothing at the budget', async () => {
      const model = await attachObservation();
      try {
        await vi.advanceTimersByTimeAsync(1_000);
        const release = peer.stallHealth();
        let detachedAt: number | undefined;
        const startedAt = performance.now();
        await streamUpdates(80, (second) => {
          stepWallClockBack();
          if (detachedAt === undefined && peer.channels[0]?.closed) detachedAt = 1 + second;
        });
        release();

        // 80 s of monotonic time passed while the wall clock went back 80 hours.
        expect(performance.now() - startedAt).toBe(80_000);
        expect(detachedAt).toBeGreaterThanOrEqual(75);
        expect(detachedAt).toBeLessThanOrEqual(76);
        expect(reset).not.toHaveBeenCalled();
      } finally {
        await model.dispose();
      }
    });

    it('still detaches a silent channel at the silence budget', async () => {
      peer.current.dropRequests = true;
      for (let second = 1; second <= 44; second += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
        stepWallClockBack();
      }
      expect(peer.channels[0]?.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(peer.channels[0]?.closed).toBe(true);
    });
  });

  it('re-initializes a server that answers nothing while a stream flushes stale results', async () => {
    // A half-open stream delivering results for requests that already timed out: bytes arrive,
    // but they answer nothing outstanding.
    const attachment = await driver.getAttachment();
    const calls = resourceClient(attachment);
    const channel = peer.current;
    const seen = channel.requestIds.length;
    const stale = Array.from({ length: 6 }, () =>
      calls.increment(undefined, { timeoutMs: 500 }).catch(() => 'timed out')
    );
    channel.holdRepliesFor(channel.requestIds.slice(seen));
    await vi.advanceTimersByTimeAsync(501);
    await expect(Promise.all(stale)).resolves.toEqual(Array(6).fill('timed out'));
    // From now on the server answers nothing new.
    const release = peer.stallHealth();
    let flushed = 0;
    let detachedAt: number | undefined;
    for (let second = 1; second <= 90 && detachedAt === undefined; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      // One stale result every 12 s, well inside the 30 s silence budget.
      if (second % 12 === 0 && channel.flushHeldReply()) flushed += 1;
      if (channel.closed) detachedAt = second;
    }
    release();

    expect(flushed).toBeGreaterThanOrEqual(5);
    // The 15 s sample is the request nothing answers: 60 s later the budget runs out.
    expect(detachedAt).toBeGreaterThanOrEqual(75);
    expect(detachedAt).toBeLessThanOrEqual(76);
    expect(reset).not.toHaveBeenCalled();
    expect(peer.opens).toBe(2);
  });

  it('does not let a withdrawn call count against the next sample', async () => {
    const attachment = await driver.getAttachment();
    // Just after the 15 s sample is answered, a call starts that the server never answers; the
    // caller cancels it at 28 s.
    await vi.advanceTimersByTimeAsync(16_000);
    const caller = new AbortController();
    void resourceClient(attachment)
      .hang(undefined, { timeoutMs: 0, signal: caller.signal })
      .catch(() => {});
    await vi.advanceTimersByTimeAsync(12_000);
    caller.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    // At 29 s the link goes silent; the 30 s sample is the first request after the withdrawal.
    peer.current.dropRequests = true;
    peer.current.dropReplies = true;
    // Silence counts from that sample (30 s), not from the withdrawn call (16 s).
    await vi.advanceTimersByTimeAsync(30_500);
    expect(peer.channels[0]?.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(peer.channels[0]?.closed).toBe(true);
  });

  it('keeps a channel that answers while its SSH probe is still running', async () => {
    let releaseSsh = () => {};
    // The sample sent at 15 s stalls; at 45 s the silence budget runs out and SSH is probed.
    await vi.advanceTimersByTimeAsync(14_999);
    peer.current.stall();
    sshProbeGate = new Promise<void>((resolve) => {
      releaseSsh = resolve;
    });
    await vi.advanceTimersByTimeAsync(30_500);
    expect(peer.channels[0]?.closed).toBe(false);
    // The stalled sample and its answer arrive while the SSH probe is outstanding.
    peer.current.unstall();
    await vi.advanceTimersByTimeAsync(0);
    releaseSsh();
    sshProbeGate = undefined;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(peer.channels[0]?.closed).toBe(false);
    expect(peer.opens).toBe(1);
    expect(reset).not.toHaveBeenCalled();
    expect(driver.state.kind).toBe('ready');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    { sshAlive: true, resets: 0 },
    { sshAlive: false, resets: 1 },
  ])(
    'detaches a channel silent for 30 s and resets SSH only when its probe fails (SSH alive: $sshAlive)',
    async ({ sshAlive, resets }) => {
      peer.current.dropRequests = true;
      sshProbeFails = !sshAlive;
      // The sample sent at 15 s has been silent for 30 s at 45 s.
      await vi.advanceTimersByTimeAsync(44_999);
      expect(driver.state.kind).toBe('ready');
      expect(reset).not.toHaveBeenCalled();
      sshProbeFails = !sshAlive;
      await vi.advanceTimersByTimeAsync(2);
      expect(peer.channels[0]?.closed).toBe(true);
      expect(reset).toHaveBeenCalledTimes(resets);
      sshProbeFails = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(driver.state.kind).toBe('ready');
      expect(peer.opens).toBe(2);
    }
  );

  it('re-initializes Wire for a server that streams but answers nothing, without an SSH reset', async () => {
    const model = await attachObservation();
    try {
      // Freeze request handling at 1 s; updates keep flowing every second.
      await vi.advanceTimersByTimeAsync(1_000);
      const release = peer.stallHealth();
      let detachedAt: number | undefined;
      // The first unanswered request is the 15 s sample; 60 s later the budget runs out.
      await streamUpdates(80, (second) => {
        if (detachedAt === undefined && peer.channels[0]?.closed) detachedAt = 1 + second;
      });
      release();

      expect(detachedAt).toBeGreaterThanOrEqual(75);
      expect(detachedAt).toBeLessThanOrEqual(76);
      expect(reset).not.toHaveBeenCalled();
      expect(peer.opens).toBe(2);
      expect(peer.initializations).toBe(2);
    } finally {
      await model.dispose();
    }
  });

  it('lands the unanswered verdict on the budget when the remaining time is fractional', async () => {
    // Timers take whole milliseconds. A deadline rounded down ends a fraction short of the budget,
    // and the next sample then starts with the budget already spent.
    const fractionalPeer = createFaultPeer();
    const fractional = createSupervisorDriver(fractionalPeer, {
      logger,
      unansweredBudgetMs: 60_000.4,
    });
    try {
      await fractional.connect();
      const attachment = await fractional.getAttachment();
      const model = remote(peerContract.observation, resourceClient(attachment).observation);
      const value = model(undefined).states.value;
      const scope = createScope({ label: 'fractional-observer' });
      observe(value, () => {}, { scope });
      await value.refresh();
      logger.info.mockClear();
      const release = fractionalPeer.stallHealth();
      let detachedAt: number | undefined;
      for (let second = 1; second <= 80 && detachedAt === undefined; second += 1) {
        fractionalPeer.observation.set(second);
        await vi.advanceTimersByTimeAsync(1_000);
        if (fractionalPeer.channels[0]?.closed) detachedAt = second;
      }
      release();
      await scope.dispose();
      await model.dispose();

      // The 15 s sample is the first request nothing answers: 60 s later, not a deadline later.
      expect(detachedAt).toBeGreaterThanOrEqual(75);
      expect(detachedAt).toBeLessThanOrEqual(76);
      expect(logger.info).toHaveBeenCalledWith(
        'Host connection detached',
        expect.objectContaining({ reason: 'unanswered' })
      );
    } finally {
      const disposing = fractional.dispose();
      await fractionalPeer.dispose();
      await vi.advanceTimersByTimeAsync(0);
      await disposing;
    }
  });

  it('retries at most every 10 s for the first two minutes of an outage, then backs off', async () => {
    // A total outage: the channel goes silent and SSH can neither answer nor be re-established.
    peer.current.dropRequests = true;
    sshProbeFails = true;
    sshDown = true;
    peer.setOffline(true);
    let lostAt: number | undefined;
    for (let second = 1; second <= 400; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      if (lostAt === undefined && peer.channels[0]?.closed) lostAt = performance.now();
    }
    expect(lostAt).toBeDefined();
    const attempts = sshAttempts.filter((at) => at >= lostAt!);
    const gaps = attempts.slice(1).map((at, index) => ({
      // When the delay before this attempt began, relative to the outage.
      after: attempts[index]! - lostAt!,
      gap: attempts[index + 1]! - attempts[index]!,
    }));
    const early = gaps.filter(({ after }) => after < 110_000);
    const late = gaps.filter(({ after }) => after > 130_000);
    expect(early.length).toBeGreaterThanOrEqual(10);
    expect(Math.max(...early.map(({ gap }) => gap))).toBeLessThanOrEqual(10_000);
    // After two minutes the schedule is exactly what it would be without the cap: by then the
    // attempt count is past the 20 s step, so every delay is the repeating 30 s step (this
    // driver's jitter source always returns 0.5, the midpoint).
    expect(late.length).toBeGreaterThanOrEqual(3);
    expect(new Set(late.map(({ gap }) => gap))).toEqual(new Set([30_000]));
    expect(warnMessagesWithin()).toEqual(['Host connection lost']);
  });

  it('keeps capped retry delays jittered, never above 10 s', async () => {
    // Hosts that lose access together must not retry in lockstep at exactly the cap.
    const jitterPeer = createFaultPeer();
    let draw = 0;
    const jittered = createSupervisorDriver(jitterPeer, {
      logger,
      random: () => [0.05, 0.35, 0.65, 0.95][draw++ % 4]!,
      ssh: {
        connected: () => sshConnected,
        establish: async () => {
          sshAttempts.push(performance.now());
          if (sshDown) throw new Error('Network unreachable');
          sshConnected = true;
        },
        reset,
        probe: async () => {
          if (sshProbeFails) throw new Error('SSH path is blackholed');
        },
      },
    });
    try {
      await jittered.connect();
      sshAttempts.length = 0;
      jitterPeer.current.dropRequests = true;
      sshProbeFails = true;
      sshDown = true;
      jitterPeer.setOffline(true);
      await vi.advanceTimersByTimeAsync(170_000);
      const gaps = sshAttempts.slice(1).map((at, index) => at - sshAttempts[index]!);
      // The first four schedule steps (0.5-5 s) are below the cap; every later one is capped.
      const capped = gaps.slice(4);
      expect(capped.length).toBeGreaterThanOrEqual(8);
      for (const gap of capped) {
        expect(gap).toBeGreaterThanOrEqual(8_000);
        expect(gap).toBeLessThanOrEqual(10_000);
      }
      expect(new Set(capped).size).toBeGreaterThanOrEqual(3);
    } finally {
      const disposing = jittered.dispose();
      await jitterPeer.dispose();
      await vi.advanceTimersByTimeAsync(0);
      await disposing;
    }
  });

  describe('a health request lost for good', () => {
    // Pins today's policy: a health sample's request is never withdrawn, and later samples wait
    // for it instead of sending another. One request lost by the peer therefore stays outstanding
    // for the life of the channel.
    async function loseTheFifteenSecondSample() {
      await vi.advanceTimersByTimeAsync(14_999);
      peer.current.dropRequests = true;
      await vi.advanceTimersByTimeAsync(2);
      peer.current.dropRequests = false;
    }

    it('stays ready while later requests are answered, and sends no further health request', async () => {
      const attachment = await driver.getAttachment();
      const calls = resourceClient(attachment);
      await loseTheFifteenSecondSample();
      const sentAfterLoss = peer.current.requestIds.length;
      let answered = 0;
      for (let second = 1; second <= 120; second += 1) {
        if (second % 5 === 0) void calls.increment(undefined).then(() => (answered += 1));
        await vi.advanceTimersByTimeAsync(1_000);
      }

      expect(answered).toBe(24);
      expect(driver.state).toMatchObject({ kind: 'ready' });
      expect(peer.opens).toBe(1);
      // Only the application's own requests were sent: the lost sample is still the one awaited.
      expect(peer.current.requestIds.length - sentAfterLoss).toBe(24);
      expect(logger.info).toHaveBeenCalledWith('Host connection suspect', expect.anything());
      expect(infoMessages()).not.toContain('Host connection answering again');
    });

    it('re-initializes Wire, without an SSH reset, once the later traffic stops', async () => {
      const attachment = await driver.getAttachment();
      const calls = resourceClient(attachment);
      await loseTheFifteenSecondSample();
      let lastAnswerAt = 0;
      for (let second = 1; second <= 20; second += 1) {
        if (second % 5 === 0)
          void calls.increment(undefined).then(() => (lastAnswerAt = performance.now()));
        await vi.advanceTimersByTimeAsync(1_000);
      }
      // Nothing else is sent, so the channel falls silent while the lost request is outstanding,
      // and the silence budget runs out 30 s after the last answer.
      let detachedAt: number | undefined;
      for (let step = 0; step < 100 && detachedAt === undefined; step += 1) {
        await vi.advanceTimersByTimeAsync(500);
        if (peer.channels[0]?.closed) detachedAt = performance.now();
      }
      expect(detachedAt! - lastAnswerAt).toBeGreaterThanOrEqual(30_000);
      expect(detachedAt! - lastAnswerAt).toBeLessThanOrEqual(31_000);
      expect(logger.info).toHaveBeenCalledWith(
        'Host connection detached',
        expect.objectContaining({ reason: 'silence', resetSsh: false })
      );
      expect(reset).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(driver.state.kind).toBe('ready');
      expect(peer.opens).toBe(2);
    });
  });

  it('keeps early wake-ups working during the capped backoff', async () => {
    peer.current.dropRequests = true;
    sshProbeFails = true;
    sshDown = true;
    peer.setOffline(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(peer.channels[0]?.closed).toBe(true);
    const before = sshAttempts.length;
    // The link returns; an online hint retries at once instead of waiting out the delay.
    sshDown = false;
    sshProbeFails = false;
    peer.setOffline(false);
    peer.current.dropRequests = false;
    driver.revalidate('online');
    await vi.advanceTimersByTimeAsync(100);
    expect(sshAttempts.length).toBeGreaterThan(before);
    expect(driver.state.kind).toBe('ready');
  });

  it('retries a wedged server at most every 10 s plus the initialize deadline while SSH answers', async () => {
    const releaseHealth = peer.stallHealth();
    const releaseInitialize = peer.stallInitialize();
    const initializedAt: number[] = [];
    const initializations = () => peer.initializations;
    let seen = initializations();
    // Detached at about 75 s (unanswered); then several failing re-initializations.
    for (let second = 0; second < 400; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      if (initializations() !== seen) {
        seen = initializations();
        initializedAt.push(second);
      }
    }
    expect(initializedAt.length).toBeGreaterThanOrEqual(6);
    const gaps = initializedAt.slice(1).map((at, index) => at - initializedAt[index]);
    // 10 s initialize deadline + at most 10 s backoff (uncapped, the schedule reaches 30 s).
    expect(Math.max(...gaps)).toBeLessThanOrEqual(21);
    expect(reset).not.toHaveBeenCalled();
    releaseInitialize();
    releaseHealth();
  });

  it('does not count a long call without a deadline while other requests are answered', async () => {
    const attachment = await driver.getAttachment();
    void resourceClient(attachment)
      .hang(undefined, { timeoutMs: 0 })
      .catch(() => {});
    await vi.advanceTimersByTimeAsync(300_000);

    expect(driver.state.kind).toBe('ready');
    expect(peer.opens).toBe(1);
  });

  it('does not count quiet time when no request awaits an answer', async () => {
    // Stop health samples from being answered only after a long idle stretch: the quiet stretch
    // itself (no requests in flight between samples) must not count as silence.
    await vi.advanceTimersByTimeAsync(14_000);
    expect(driver.state.kind).toBe('ready');
    peer.current.dropReplies = true;
    // Sample at 15 s, silent from 15 s: still ready at 44 s although nothing arrived after the
    // last answer near 0 s (counting from it would have detached at 30 s).
    await vi.advanceTimersByTimeAsync(30_000);
    expect(peer.channels[0]?.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(peer.channels[0]?.closed).toBe(true);
  });

  it('flags a silent ready Host as slow after about 9 s and clears it when data arrives', async () => {
    const model = await attachObservation();
    try {
      await vi.advanceTimersByTimeAsync(14_999 - 1_000);
      peer.current.dropRequests = true;
      peer.current.dropReplies = true;
      // The 15 s sample is outstanding from then on.
      await vi.advanceTimersByTimeAsync(9_500);
      expect(driver.state).toMatchObject({ kind: 'ready' });
      expect(driver.state).not.toHaveProperty('slow');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(driver.state).toMatchObject({ kind: 'ready', slow: true });
      // Display only: still usable, nothing detached or reset.
      await expect(driver.awaitUsable()).resolves.toMatchObject({ success: true });
      expect(peer.opens).toBe(1);
      expect(reset).not.toHaveBeenCalled();

      // The first byte clears it at once, before any further sample.
      peer.current.dropRequests = false;
      peer.current.dropReplies = false;
      peer.observation.set((pushed += 1));
      await vi.advanceTimersByTimeAsync(0);
      expect(driver.state).toEqual({ kind: 'ready', generation: expect.any(Number) });
      expect(peer.opens).toBe(1);
    } finally {
      await model.dispose();
    }
  });

  it('flags slow about 9 s into silence even when it starts right after a health sample', async () => {
    const attachment = await driver.getAttachment();
    // Just after the 15 s sample was answered: the next sample is 15 s away.
    await vi.advanceTimersByTimeAsync(15_500);
    peer.current.dropRequests = true;
    peer.current.dropReplies = true;
    // A user request starts waiting now.
    void resourceClient(attachment)
      .increment(undefined, { timeoutMs: 0 })
      .catch(() => {});
    await vi.advanceTimersByTimeAsync(8_500);
    expect(driver.state).not.toHaveProperty('slow');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(driver.state).toMatchObject({ kind: 'ready', slow: true });
    expect(peer.opens).toBe(1);
  });

  describe('connection events', () => {
    it('logs suspect, detach, SSH reset and ready with the reason and episode length', async () => {
      logger.info.mockClear();
      peer.current.dropRequests = true;
      sshProbeFails = true;
      await vi.advanceTimersByTimeAsync(45_001);
      sshProbeFails = false;
      await vi.advanceTimersByTimeAsync(1_000);

      expect(infoMessages()).toEqual([
        'Host connection suspect',
        'Host connection slow',
        'Host connection detached',
        'Host SSH connection reset',
        'Host connection ready',
      ]);
      expect(logger.info.mock.calls[2]?.[1]).toMatchObject({
        reason: 'silence',
        resetSsh: true,
        silentForMs: 30_000,
      });
      expect(logger.info.mock.calls[3]?.[1]).toMatchObject({
        reason: 'silence',
        sshProbe: 'failed',
      });
      expect(logger.info.mock.calls[4]?.[1]).toMatchObject({
        reason: 'silence',
        attempts: 1,
        episodeMs: expect.any(Number),
      });
      // Back-to-back samples during the 30 s of doubt: debug lines stay rate-limited.
      expect(logger.debug.mock.calls.length).toBeLessThanOrEqual(8);
      // Exactly two warn-level lines per outage, visible at the default log level.
      expect(logger.warn.mock.calls).toEqual([
        [
          'Host connection lost',
          expect.objectContaining({
            reason: 'silence',
            silenceSeconds: 30,
            secondsSinceLastAnswer: expect.any(Number),
            sshReset: true,
          }),
        ],
        [
          'Host connection restored',
          expect.objectContaining({
            reason: 'silence',
            episodeSeconds: expect.any(Number),
            attempts: 1,
          }),
        ],
      ]);
      expect(logger.warn.mock.calls[1]?.[1]).not.toHaveProperty('inputCallsRejected');
    });

    it('logs a recovered doubt without a detach', async () => {
      logger.info.mockClear();
      await vi.advanceTimersByTimeAsync(14_999);
      peer.current.stall();
      await vi.advanceTimersByTimeAsync(10_000);
      peer.current.unstall();
      await vi.advanceTimersByTimeAsync(5_001);

      // The delayed sample is answered when the stall ends, about 10 s after it was sent.
      expect(infoMessages()).toEqual([
        'Host connection suspect',
        'Host connection slow',
        'Host connection no longer slow',
        'Host connection answering again',
      ]);
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe('suspend and resume', () => {
    it('does not let bytes heard before sleep vouch for the channel after resume', async () => {
      const model = await attachObservation();
      try {
        await streamUpdates(5);
        peer.current.dropRequests = true;
        peer.current.dropReplies = true;
        driver.supervisor.suspendSystem();
        driver.supervisor.resume();
        // Nothing heard since resume: one missed sample deadline is conclusive.
        await vi.advanceTimersByTimeAsync(5_001);
        expect(peer.channels[0]?.closed).toBe(true);
      } finally {
        await model.dispose();
      }
    });

    it('does not count time asleep against the unanswered budget, but counts awake time', async () => {
      const model = await attachObservation();
      try {
        await vi.advanceTimersByTimeAsync(1_000);
        const release = peer.stallHealth();
        // 50 s awake: the 15 s sample has been unanswered for 35 s.
        await streamUpdates(49);
        driver.supervisor.suspendSystem();
        // The clock counts this sleep (a monotonic clock does on some platforms); it is excluded.
        await vi.advanceTimersByTimeAsync(30_000);
        driver.supervisor.resume();
        // Bytes keep arriving after resume. 35 s of the budget were spent awake before the
        // suspend, so it runs out about 25 s after resume.
        await streamUpdates(23);
        expect(peer.channels[0]?.closed).toBe(false);
        await streamUpdates(4);
        expect(peer.channels[0]?.closed).toBe(true);
        expect(reset).not.toHaveBeenCalled();
        release();
      } finally {
        await model.dispose();
      }
    });

    it('does not let repeated resumes postpone the unanswered budget', async () => {
      const model = await attachObservation();
      try {
        await vi.advanceTimersByTimeAsync(1_000);
        const release = peer.stallHealth();
        let detachedAt: number | undefined;
        // A resume (or a scheduling gap) every 10 s, with no suspend before it.
        await streamUpdates(80, (second) => {
          if (second % 10 === 0 && !peer.channels[0]?.closed) driver.supervisor.resume();
          if (detachedAt === undefined && peer.channels[0]?.closed) detachedAt = 1 + second;
        });
        release();
        // The resume at 11 s sends the first sample nothing answers. Six more resumes follow, yet
        // the budget still runs out 60 s after that sample.
        expect(detachedAt).toBeGreaterThanOrEqual(71);
        expect(detachedAt).toBeLessThanOrEqual(72);
        expect(logger.info).toHaveBeenCalledWith(
          'Host connection detached',
          expect.objectContaining({ reason: 'unanswered', unansweredForMs: 60_000 })
        );
      } finally {
        await model.dispose();
      }
    });
  });

  describe('half-open SSH transport', () => {
    it('recovers when a half-open SSH link answers the initial probe from buffered data and drops re-init writes', async () => {
      // Simulate a half-open SSH connection: writes to the Wire transport succeed locally without
      // error or close but are never delivered to the peer. The first `true` probe completes from
      // buffered data so SSH is initially kept while Wire attempts to re-initialize; once that
      // initialize attempt times out on the half-open transport, the follow-up SSH probe fails,
      // SSH is reset, and the next attempt recovers cleanly.
      const halfOpenPeer = createFaultPeer();
      let halfOpenSsh = false;
      const pendingProbe = vi.fn(
        (signal: AbortSignal) =>
          new Promise<void>((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
      );
      const droppedInitialize = vi.fn();
      let localSshConnected = true;
      const localReset = vi.fn(() => {
        localSshConnected = false;
        halfOpenSsh = false;
      });
      const localLogger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
      const target = {
        kind: 'ssh' as const,
        sshConnectionId: 'remote:half-open-host',
        socketPath: '/workspace.sock',
      };
      const localDriver = createSupervisorDriver(halfOpenPeer, {
        logger: localLogger,
        ssh: {
          connected: () => localSshConnected,
          establish: async () => {
            localSshConnected = true;
          },
          reset: localReset,
          probe: async (signal) => {
            // Probes can still drain buffered success replies before Wire opens a fresh channel.
            if (halfOpenSsh && halfOpenPeer.opens > 1) await pendingProbe(signal);
          },
        },
        runtime: {
          prepare: async () => target,
          open: async () => {
            const transport = await halfOpenPeer.openTransport();
            // Any Wire channel opened over the still-half-open SSH accepts writes but never delivers.
            if (!halfOpenSsh) return transport;
            halfOpenPeer.current.dropRequests = true;
            return {
              ...transport,
              post(message) {
                if (message.kind === 'call' && message.path === 'initialize') {
                  droppedInitialize();
                }
                transport.post(message);
              },
            };
          },
          cancel() {},
        },
      });
      try {
        await expect(localDriver.connect()).resolves.toMatchObject({ success: true });
        expect(halfOpenPeer.opens).toBe(1);

        // Link becomes half-open: current channel accepts writes without delivering them.
        halfOpenSsh = true;
        halfOpenPeer.current.dropRequests = true;

        // 15 s health interval + 30 s silence budget: Wire detaches, but the first SSH probe
        // completes from buffered data so SSH is kept for the first Wire re-init attempt.
        await vi.advanceTimersByTimeAsync(45_001);
        expect(halfOpenPeer.channels[0]?.closed).toBe(true);
        expect(localReset).not.toHaveBeenCalled();
        expect(localLogger.info).toHaveBeenCalledWith(
          'Host connection detached',
          expect.objectContaining({ reason: 'silence', resetSsh: false })
        );
        expect(halfOpenPeer.opens).toBe(2);
        expect(halfOpenPeer.initializations).toBe(1);
        expect(droppedInitialize).toHaveBeenCalledOnce();
        expect(pendingProbe).not.toHaveBeenCalled();

        // Wire has to wait out its own 10 s deadline before opening a fresh SSH probe.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(halfOpenPeer.channels[1]?.closed).toBe(true);
        expect(pendingProbe).toHaveBeenCalledOnce();
        expect(localReset).not.toHaveBeenCalled();

        // The second probe receives no buffered reply, so only its 5 s deadline can reset SSH.
        await vi.advanceTimersByTimeAsync(4_998);
        expect(localReset).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_002);
        expect(localReset).toHaveBeenCalledOnce();
        expect(localLogger.info).toHaveBeenCalledWith(
          'Host SSH connection reset',
          expect.objectContaining({ reason: 'channel-establishment-failed', phase: 'handshaking' })
        );
        expect(halfOpenPeer.opens).toBe(3);
        expect(halfOpenPeer.initializations).toBe(2);
        expect(localDriver.state.kind).toBe('ready');
      } finally {
        const disposing = localDriver.dispose();
        await halfOpenPeer.dispose();
        await vi.advanceTimersByTimeAsync(0);
        await disposing;
      }
    });
  });
});

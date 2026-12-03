import { deferred } from '@emdash/shared/testing';
import fc from 'fast-check';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createFaultPeer, createSupervisorDriver } from './testing/connection-supervisor-fixture';

/*
 * Laws of the Host connection supervisor (ADR 0008), run against the real supervisor with only
 * the network, SSH and provisioning simulated (testing/connection-supervisor-fixture.ts).
 *
 * 1. Retry timing during a total outage, for every random source and outage start:
 *    a. every gap between SSH attempts that starts in the first 110 s of the outage is at most
 *       10 s (the early-outage cap);
 *    b. with random draws in [0.05, 1), every gap from the sixth attempt on (schedule steps of
 *       20 s and more, so capped) is in [8 s, 10 s) and never exactly the cap: capped delays
 *       keep their own jitter below the cap.
 * 2. For every unanswered budget B with a fractional part, a channel whose health requests stop
 *    being answered detaches within one second after B has passed since the first unanswered
 *    request, not a sample deadline later.
 * 3. For every SSH probe duration and every moment before the awaited probe settles (released,
 *    or its 5 s timeout) at which the stalled channel delivers its answer, a channel that
 *    answered during the probe stays attached and ready.
 * 4. For every phase (SSH or runtime preparation) whose success is already queued and every
 *    number of microtask turns before the user disconnects, Disconnect wins: the Host ends
 *    `suspended` by the user and no transport is opened after the Disconnect.
 *
 * Fake timers are installed inside each run and removed in `finally`, with an `onTestFinished`
 * hook as a backstop (agents/workflows/testing.md).
 *
 * Guards:
 * - 216dbbc308 (#3444) after a 60 s outage the backoff had reached its 20 s step, so the Host
 *   came back up to 18.6 s after the link did (law 1a).
 * - e9583d93e0 (#3444) capped retries were exactly 10 s apart, so Hosts that lost access together
 *   retried in synchronized waves (law 1b).
 * - c54192a46c (#3444) a liveness sample ended a fraction short of the budget and the verdict
 *   landed a full health deadline late (law 2).
 * - 96a6424650 (#3444) a channel that answered while SSH was being probed was still detached
 *   (law 3).
 * - 78f255aa55 (#3127) a recovery step that had already succeeded resumed after Disconnect and
 *   re-attached the Host (law 4).
 */

/**
 * Timeouts scale with the configured run count (agents/workflows/testing.md): 30 ms per run, at
 * least 15 s (15 s at the default 100 runs, 60 s at FC_NUM_RUNS=2000; law 1 needs about 6 s for
 * 2,000 runs on one core). fast-check stops itself, as a failure, at 80% of that, so a slow or
 * hanging run fails well before Vitest's timeout and never runs into the next test.
 */
const TEST_TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const ASSERT_PARAMS = {
  interruptAfterTimeLimit: Math.floor(TEST_TIMEOUT_MS * 0.8),
  markInterruptAsFailure: true,
};

/**
 * Fake timers for one property run, restored when the run ends. A hook registered for the current
 * test restores real timers however that test ends (pass, failure or timeout), and runs that
 * start after it has ended refuse to install fake timers, so no timer state reaches the next test.
 */
function fakeTimersForThisTest(): <T>(run: () => Promise<T>) => Promise<T> {
  let finished = false;
  onTestFinished(() => {
    finished = true;
    vi.useRealTimers();
  });
  return async (run) => {
    if (finished) throw new Error('the test has already finished');
    vi.useFakeTimers();
    try {
      return await run();
    } finally {
      if (!finished) vi.useRealTimers();
    }
  };
}

/** A fraction in [min/1000, max/1000] drawn uniformly in thousandths. */
const thousandths = (min: number, max: number) => fc.integer({ min, max }).map((n) => n / 1_000);

/** Disposes the driver and peer while fake timers are still installed. */
async function teardown(
  driver: ReturnType<typeof createSupervisorDriver>,
  peer: ReturnType<typeof createFaultPeer>
): Promise<void> {
  const disposing = driver.dispose();
  await peer.dispose();
  await vi.advanceTimersByTimeAsync(0);
  await disposing;
}

const quietLogger = () => ({ warn: () => {}, info: () => {}, debug: () => {} });

describe('Host connection supervisor properties', () => {
  it(
    'caps early retries at 10 s and keeps capped retries jittered below the cap',
    async () => {
      const withFakeTimers = fakeTimersForThisTest();
      const draw = thousandths(50, 999);
      await fc.assert(
        fc.asyncProperty(
          fc.array(draw, { minLength: 1, maxLength: 8 }),
          fc.integer({ min: 0, max: 20_000 }),
          (draws, outageAfterMs) =>
            withFakeTimers(async () => {
              const peer = createFaultPeer();
              const attempts: number[] = [];
              let sshConnected = true;
              let sshDown = false;
              let next = 0;
              const driver = createSupervisorDriver(peer, {
                logger: quietLogger(),
                random: () => draws[next++ % draws.length]!,
                ssh: {
                  connected: () => sshConnected,
                  establish: async () => {
                    attempts.push(performance.now());
                    if (sshDown) throw new Error('Network unreachable');
                    sshConnected = true;
                  },
                  reset: () => {
                    sshConnected = false;
                  },
                  probe: async () => {
                    if (sshDown) throw new Error('SSH path is blackholed');
                  },
                },
              });
              try {
                await driver.connect();
                await vi.advanceTimersByTimeAsync(outageAfterMs);
                attempts.length = 0;
                peer.current.dropRequests = true;
                sshDown = true;
                peer.setOffline(true);
                await vi.advanceTimersByTimeAsync(170_000);

                const first = attempts[0];
                expect(first).toBeDefined();
                const early = attempts
                  .slice(1)
                  .map((at, index) => ({
                    index,
                    start: attempts[index]!,
                    gap: at - attempts[index]!,
                  }))
                  .filter(({ start }) => start - first! < 110_000);
                expect(early.length).toBeGreaterThanOrEqual(8);
                for (const { index, gap } of early) {
                  expect(gap).toBeLessThanOrEqual(10_000);
                  // From the sixth attempt the schedule's steps (20 s, 30 s) exceed the cap, so the
                  // delay is the capped one, jittered below the cap. Earlier steps are the schedule's
                  // own (the 10 s step may jitter to exactly 10 s).
                  if (index >= 5) {
                    expect(gap).toBeGreaterThanOrEqual(8_000);
                    expect(gap).not.toBe(10_000);
                  }
                }
              } finally {
                await teardown(driver, peer);
              }
            })
        ),
        ASSERT_PARAMS
      );
    },
    TEST_TIMEOUT_MS
  );

  it(
    'detaches an unanswered channel within a second after a fractional budget',
    async () => {
      const withFakeTimers = fakeTimersForThisTest();
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 31, max: 70 }),
          thousandths(1, 999),
          (seconds, fraction) =>
            withFakeTimers(async () => {
              const budget = seconds * 1_000 + fraction;
              const peer = createFaultPeer();
              const driver = createSupervisorDriver(peer, {
                logger: quietLogger(),
                unansweredBudgetMs: budget,
                // Only the unanswered budget is under test; silence never runs out here.
                silenceBudgetMs: 10_000_000,
              });
              try {
                await driver.connect();
                const connectedAt = performance.now();
                const release = peer.stallHealth();
                // The 15 s health sample is the first request nothing answers.
                const firstUnansweredAt = connectedAt + 15_000;
                await vi.advanceTimersByTimeAsync(
                  firstUnansweredAt + budget - 1 - performance.now()
                );
                expect(peer.channels[0]?.closed).toBe(false);
                await vi.advanceTimersByTimeAsync(1_000 + 1);
                expect(peer.channels[0]?.closed).toBe(true);
                release();
              } finally {
                await teardown(driver, peer);
              }
            })
        ),
        ASSERT_PARAMS
      );
    },
    TEST_TIMEOUT_MS
  );

  it(
    'keeps a channel that answers at any moment while its SSH probe runs',
    async () => {
      const withFakeTimers = fakeTimersForThisTest();
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 1, max: 6_000 }), thousandths(0, 999), (probeMs, at) =>
          withFakeTimers(async () => {
            const peer = createFaultPeer();
            const probeStarts: number[] = [];
            let probeGate: Promise<void> | undefined;
            const reset = vi.fn();
            const driver = createSupervisorDriver(peer, {
              logger: quietLogger(),
              ssh: {
                connected: () => true,
                establish: async () => {},
                reset,
                probe: async () => {
                  probeStarts.push(performance.now());
                  if (probeGate) await probeGate;
                },
              },
            });
            try {
              await driver.connect();
              const t0 = performance.now();
              // The sample sent at 15 s stalls; at 45 s the silence budget runs out and the
              // supervisor waits for the SSH probe that runs alongside its last sample.
              await vi.advanceTimersByTimeAsync(14_999);
              peer.current.stall();
              const probe = deferred<void>();
              probeGate = probe.promise;
              await vi.advanceTimersByTimeAsync(30_500);
              expect(peer.channels[0]?.closed).toBe(false);
              const now = performance.now();
              const awaited = Math.max(...probeStarts.filter((start) => start <= t0 + 45_000));
              // The probe settles when released or at its 5 s timeout, whichever comes first.
              const settlesAt = Math.min(now + probeMs, awaited + 5_000);
              fc.pre(settlesAt - now >= 1);
              const answerAfter = Math.floor((settlesAt - now) * at);
              await vi.advanceTimersByTimeAsync(answerAfter);
              // The stalled sample and its answer arrive while the probe is outstanding.
              peer.current.unstall();
              await vi.advanceTimersByTimeAsync(Math.max(0, now + probeMs - performance.now()));
              probe.resolve();
              probeGate = undefined;
              await vi.advanceTimersByTimeAsync(1_000);

              expect(peer.channels[0]?.closed).toBe(false);
              expect(peer.opens).toBe(1);
              expect(reset).not.toHaveBeenCalled();
              expect(driver.state.kind).toBe('ready');
            } finally {
              await teardown(driver, peer);
            }
          })
        ),
        ASSERT_PARAMS
      );
    },
    TEST_TIMEOUT_MS
  );

  it(
    'keeps Disconnect authoritative over a recovery step that already succeeded',
    async () => {
      const withFakeTimers = fakeTimersForThisTest();
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom('ssh' as const, 'preparation' as const),
          fc.integer({ min: 0, max: 6 }),
          (phase, turns) =>
            withFakeTimers(async () => {
              const peer = createFaultPeer();
              const ssh = deferred<void>();
              const target = {
                kind: 'ssh' as const,
                sshConnectionId: 'acceptance-host',
                socketPath: '/workspace.sock',
              };
              const prepared = deferred<typeof target>();
              const driver = createSupervisorDriver(peer, {
                logger: quietLogger(),
                ssh: {
                  connected: () => phase !== 'ssh',
                  establish: () => (phase === 'ssh' ? ssh.promise : Promise.resolve()),
                  reset() {},
                  probe: async () => {},
                },
                runtime: {
                  prepare: () => prepared.promise,
                  open: () => peer.openTransport(),
                  cancel() {},
                },
              });
              try {
                const connecting = driver.connect();
                await vi.advanceTimersByTimeAsync(0);
                if (phase === 'ssh') ssh.resolve();
                else prepared.resolve(target);
                let disconnecting: Promise<void> = Promise.resolve();
                let opensAtDisconnect = 0;
                let chain = Promise.resolve();
                for (let turn = 0; turn < turns; turn += 1) chain = chain.then(() => {});
                await chain.then(() => {
                  opensAtDisconnect = peer.opens;
                  disconnecting = driver.disconnect();
                });
                await disconnecting;
                await connecting;
                await vi.advanceTimersByTimeAsync(1_000);

                expect(driver.state).toEqual({ kind: 'suspended', reason: 'user-disconnected' });
                expect(peer.opens).toBe(opensAtDisconnect);
              } finally {
                await teardown(driver, peer);
              }
            })
        ),
        ASSERT_PARAMS
      );
    },
    TEST_TIMEOUT_MS
  );
});

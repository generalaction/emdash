/**
 * Property test for polling the device authorization token endpoint (RFC 8628), driven by a
 * fake clock and a scripted token server; no network.
 *
 * Law: for every sequence of server answers (pending, slow down, 5xx, network failure, token,
 * denied, expired) and every moment the user cancels (before any poll or during any wait):
 * - after the cancel no request is sent, and the result is the cancellation, never a token;
 * - without a cancel, the result follows the first final answer, waits grow by 5 s after each
 *   `slow_down`, and nothing is polled after the code's deadline.
 *
 * Guards:
 * - 138f61be66 fix(github): more flow more robust and better feedback for users (#422): a cancel
 *   arriving during the wait between polls still sent a request and could accept a token.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { pollDeviceToken } from './oauth-device';

type Answer = 'pending' | 'slow_down' | '5xx' | 'network' | 'token' | 'denied' | 'expired';

function respond(answer: Answer): Response {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  switch (answer) {
    case 'pending':
      return json(400, { error: 'authorization_pending' });
    case 'slow_down':
      return json(400, { error: 'slow_down' });
    case '5xx':
      return json(503, {});
    case 'token':
      return json(200, { access_token: 'tok' });
    case 'denied':
      return json(400, { error: 'access_denied' });
    case 'expired':
      return json(400, { error: 'expired_token' });
    default:
      throw new Error('unreachable');
  }
}

const answers = fc.array(
  fc.constantFrom<Answer>('pending', 'slow_down', '5xx', 'network', 'token', 'denied', 'expired'),
  { maxLength: 8 }
);

describe('pollDeviceToken', () => {
  it('never polls or returns a token after a cancel, and otherwise follows the server', async () => {
    await fc.assert(
      fc.asyncProperty(
        answers,
        fc.option(fc.nat(8), { nil: undefined }),
        fc.integer({ min: 1, max: 10 }),
        async (script, cancelDuringWait, interval) => {
          const controller = new AbortController();
          let now = 0;
          let waits = 0;
          const requestsAt: number[] = [];
          const sleeps: number[] = [];
          const expiresIn = 600;
          let next = 0;
          const result = await pollDeviceToken({
            url: 'https://auth.example/token',
            clientId: 'client',
            provider: 'Example',
            authorization: {
              deviceCode: 'd',
              userCode: 'u',
              verificationUri: 'https://auth.example/device',
              expiresIn,
              interval,
            },
            signal: controller.signal,
            now: () => now,
            sleep: async (ms) => {
              sleeps.push(ms);
              now += ms;
              if (cancelDuringWait === waits) controller.abort();
              waits += 1;
            },
            fetch: async () => {
              requestsAt.push(now);
              const answer = script[next++] ?? 'pending';
              if (answer === 'network')
                throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
              return respond(answer);
            },
          });

          // Expected outcome, worked out from the script before looking at the result: each wait
          // lasts the current interval, polling stops at the deadline, `slow_down` adds 5 s, and
          // a cancel during wait w stops polling before the request that would follow it.
          let t = 0;
          let wait = interval;
          let requests = 0;
          const expectedSleeps: number[] = [];
          let expected: { ok: true } | { ok: false; message: RegExp };
          for (let w = 0; ; w++) {
            t += wait * 1000;
            expectedSleeps.push(wait * 1000);
            if (cancelDuringWait === w) {
              expected = { ok: false, message: /cancelled/ };
              break;
            }
            if (t >= expiresIn * 1000) {
              expected = { ok: false, message: /expired/ };
              break;
            }
            const answer = script[requests++] ?? 'pending';
            if (answer === 'token') {
              expected = { ok: true };
              break;
            }
            if (answer === 'denied') {
              expected = { ok: false, message: /denied/ };
              break;
            }
            if (answer === 'expired') {
              expected = { ok: false, message: /expired/ };
              break;
            }
            if (answer === 'slow_down') wait += 5;
          }

          expect(requestsAt).toHaveLength(requests);
          expect(result.success).toBe(expected.ok);
          if (result.success) expect(result.data.accessToken).toBe('tok');
          else if (!expected.ok) expect(result.error.message).toMatch(expected.message);
          // Polling only between waits, each request after a full wait and before the deadline.
          for (const at of requestsAt) expect(at).toBeLessThan(expiresIn * 1000);
          expect(sleeps).toEqual(expectedSleeps);
        }
      )
    );
  });
});

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { assertSafeGitRemoteUrl, GitRemoteUrlValidationError } from './errors';

// Property: a rejected remote URL never carries its credentials into the error. For every
// URL with userinfo (`<scheme>://<user>:<password>@<host>/<path>`) made unsafe by a
// leading option dash, assertSafeGitRemoteUrl throws a GitRemoteUrlValidationError
// whose message and `url` field contain neither the password nor the full userinfo.
//
// Guards:
// - 513bfbe017 (#3576): the rejected URL was echoed verbatim into the error message, which
//   becomes a Wire error, so a token-bearing URL reached the desktop and its logs.

const params = { seed: 0x3576, numRuns: Number(process.env.FC_NUM_RUNS ?? 100) };

const secretArb = fc.stringMatching(/^[A-Za-z0-9_]{12,32}$/);
const urlArb = fc.record({
  dashes: fc.constantFrom('-', '--', '--upload-pack='),
  scheme: fc.constantFrom('https', 'http', 'ssh'),
  user: fc.constantFrom('x-access-token', 'oauth2', 'git', 'me'),
  password: secretArb,
  host: fc.constantFrom('github.com', 'gitlab.example.com:8443', '10.0.0.1'),
  repo: fc.stringMatching(/^[a-z][a-z0-9-]{0,10}\/[a-z][a-z0-9-]{0,10}(\.git)?$/),
});

describe('assertSafeGitRemoteUrl (property)', () => {
  it('never puts URL credentials into the error', () => {
    fc.assert(
      fc.property(urlArb, ({ dashes, scheme, user, password, host, repo }) => {
        const url = `${dashes}${scheme}://${user}:${password}@${host}/${repo}`;
        let caught: unknown;
        try {
          assertSafeGitRemoteUrl(url);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(GitRemoteUrlValidationError);
        const error = caught as GitRemoteUrlValidationError;
        for (const text of [error.message, error.url]) {
          expect(text).not.toContain(password);
        }
      }),
      params
    );
  });
});

/**
 * Property test: the source-control push and publish procedures accept only a remote name.
 *
 * Law: for every string, the Wire input of `checkout.push` (options.remote) and
 * `checkout.publish` (remote) accepts it only when it is a plain remote name: never a URL, an
 * absolute or relative path, an empty string, or a value starting with "-" or ".".
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { sourceControlContract } from './contract';

const remote = fc.oneof(
  fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/),
  fc.constantFrom(
    '',
    '.',
    '..',
    '-x',
    '/tmp/repo',
    '../repo',
    'a/../b',
    'file:///tmp/r',
    'host:path'
  ),
  fc.constantFrom('https://github.com/o/r.git', 'git@github.com:o/r.git', 'C:\\repo', 'a b'),
  fc.string({ maxLength: 10 })
);

function looksLikeLocation(value: string): boolean {
  return (
    value === '' ||
    /^[-./]/.test(value) ||
    /[:\\\s\u0000]/.test(value) ||
    value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  );
}

describe('push and publish Wire input', () => {
  it('accepts only plain remote names', () => {
    fc.assert(
      fc.property(remote, (value) => {
        const push = sourceControlContract.checkout.push.input.safeParse({
          workspaceId: 'w',
          options: { remote: value },
        });
        const publish = sourceControlContract.checkout.publish.input.safeParse({
          workspaceId: 'w',
          remote: value,
        });
        expect(push.success).toBe(!looksLikeLocation(value));
        expect(publish.success).toBe(!looksLikeLocation(value));
      })
    );
  });
});

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseGitRemoteUrl } from './git-remote';

// A path segment as it appears in a remote URL: no slash, not only dots, and a repository name
// that does not itself end in `.git` (that suffix is always read as the `.git` ending).
const segment = fc
  .stringMatching(/^[A-Za-z0-9._-]{1,12}$/)
  .filter((s) => !/^\.+$/.test(s) && !s.toLowerCase().endsWith('.git'));

const remote = fc.constantFrom(
  (host: string, path: string) => `https://${host}/${path}`,
  (host: string, path: string) => `git@${host}:${path}`,
  (host: string, path: string) => `ssh://git@${host}/${path}`
);

describe('parseGitRemoteUrl', () => {
  it('reads every spelling of a remote ending (.git, trailing slashes) as the same slug', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('gitlab.example.com', 'git.example.org'),
        fc.array(segment, { minLength: 2, maxLength: 3 }),
        remote,
        fc.constantFrom('', '.git', '/', '//', '.git/', '.git//'),
        (host, parts, format, suffix) => {
          const path = parts.join('/');
          expect(parseGitRemoteUrl(format(host, path))).toEqual({ host, slug: path });
          expect(parseGitRemoteUrl(format(host, path + suffix))).toEqual({ host, slug: path });
        }
      )
    );
  });
});

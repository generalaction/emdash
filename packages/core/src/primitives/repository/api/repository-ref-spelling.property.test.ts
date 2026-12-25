/**
 * Property test: `parseRepositoryRef` reads every spelling of a remote's ending as the same
 * repository identity (owner, name, repository URL).
 *
 * Law: for every host, owner/repository path of one-segment names (none ending in `.git`), and
 * https, scp (`git@host:path` and `host:path`) and ssh remote forms, the endings `""`, `.git`,
 * `.GIT`, `/`, `//`, `.git/` and `.git//` parse to the same result as the plain path.
 *
 * Guards:
 * - 5f21b7f0b1 fix(repository): read a remote ending in .git/ as the same repository: `.git` was
 *   stripped before trailing slashes were trimmed, so `https://github.com/o/r.git/` parsed as
 *   `o/r.git`.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseRepositoryRef } from './repository-ref';

// A path segment as it appears in a remote URL: no slash, not only dots, and a repository name
// that does not itself end in `.git` (that suffix is always read as the `.git` ending).
const segment = fc
  .stringMatching(/^[A-Za-z0-9._-]{1,12}$/)
  .filter((s) => !/^\.+$/.test(s) && !s.toLowerCase().endsWith('.git'));

const remote = fc.constantFrom(
  (host: string, path: string) => `https://${host}/${path}`,
  (host: string, path: string) => `git@${host}:${path}`,
  (host: string, path: string) => `${host}:${path}`,
  (host: string, path: string) => `ssh://git@${host}/${path}`
);

describe('parseRepositoryRef', () => {
  it('reads every spelling of a remote ending (.git, trailing slashes) as the same repository', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('github.com', 'gitlab.example.com'),
        fc.array(segment, { minLength: 2, maxLength: 3 }),
        remote,
        fc.constantFrom('', '.git', '.GIT', '/', '//', '.git/', '.git//'),
        (host, parts, format, suffix) => {
          const path = parts.join('/');
          const plain = parseRepositoryRef(format(host, path));
          expect(plain?.nameWithOwner).toBe(path);
          expect(parseRepositoryRef(format(host, path + suffix))).toEqual(plain);
        }
      )
    );
  });
});

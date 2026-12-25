import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compileWorktreePayload, deriveWorktreePoolPath } from './compile-worktree-payload';

// Law: for every repository path, worktree root (POSIX or Windows) and branch name, the generated
// worktree path is `<root>/<pool>/<branch-dir>`: the pool is deriveWorktreePoolPath's result,
// and the pool and branch directories are each one safe path segment on that platform — no
// separator, not `.` or `..`, and on Windows none of `<>:"|?*`, no control character, no trailing
// space or dot, and no reserved device name. So a project or branch name can never place a
// worktree outside its pool or produce a path the platform cannot create.
// Law (names that are already safe are kept): a repository directory and a branch name that are
// already one safe plain-ASCII segment come back as the pool name (followed by `-` and 8 hex
// digits) and as the worktree directory, so different repositories get different pools and
// different such branches get different worktrees.
//
// Carries the remote path semantics regression guarantee of ebb041949e and c35102d10d.
//
// Guards:
// - 064153db1a: on Windows the worktree pool directory used the raw repository directory name,
//   so names with characters illegal on Windows (`<>:"|?*`, device names) produced paths the
//   platform cannot create. (83dfc18e1c, #1811, sanitized the project name the pool was then
//   named after; the pool is no longer named after the project, so that code is gone.)
//
// Run count and seed come from tooling/vitest/setup-fast-check.mjs.

const nameChar = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...'abcXYZ019_-'.split('')) },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      '/',
      '\\',
      '.',
      '..',
      ' ',
      ':',
      '*',
      '?',
      '"',
      '<',
      '>',
      '|',
      '\u0001',
      '\t',
      'CON',
      'nul',
      'com1',
      'LPT9.',
      '@{',
      '~',
      '^'
    ),
  },
  { weight: 1, arbitrary: fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }) }
);
const name = fc.string({ unit: nameChar, minLength: 1, maxLength: 16 });
// A single directory name as it can appear at the end of a repository path.
const repoDirectory = (separators: RegExp) =>
  name.filter((value) => !separators.test(value) && !value.includes('\0'));

const posixCase = fc.record({
  platform: fc.constant('posix' as const),
  worktreeRoot: fc.constantFrom('/worktrees', '/home/me/emdash/worktrees/', '/'),
  repoPath: repoDirectory(/\//u).map((dir) => `/home/me/code/${dir}`),
  branchName: name,
});
const windowsCase = fc.record({
  platform: fc.constant('windows' as const),
  worktreeRoot: fc.constantFrom(
    'C:\\wt',
    'D:/emdash/worktrees',
    'C:\\wt\\',
    '\\\\server\\share\\wt'
  ),
  repoPath: repoDirectory(/[\\/]/u).map((dir) => `C:\\code\\${dir}`),
  branchName: name,
});

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

function isSafeSegment(segment: string, platform: 'posix' | 'windows'): boolean {
  if (!segment || segment === '.' || segment === '..' || segment.includes('\0')) return false;
  if (platform === 'posix') return !segment.includes('/');
  return (
    !/[<>:"/\\|?*\u0000-\u001f]/u.test(segment) &&
    !/[ .]$/u.test(segment) &&
    !WINDOWS_RESERVED.test(segment)
  );
}

describe('compileWorktreePayload properties', () => {
  it('places every worktree one safe directory below its pool', () => {
    fc.assert(
      fc.property(fc.oneof(posixCase, windowsCase), (input) => {
        const separator = input.platform === 'windows' ? '\\' : '/';
        const pool = deriveWorktreePoolPath(input);
        const { worktreePath } = compileWorktreePayload(input);

        const root = input.worktreeRoot.replace(/[\\/]+$/u, '');
        expect(pool.startsWith(`${root}${separator}`)).toBe(true);
        expect(worktreePath.startsWith(`${pool}${separator}`)).toBe(true);

        const poolSegment = pool.slice(root.length + 1);
        const branchSegment = worktreePath.slice(pool.length + 1);
        expect({ poolSegment, safe: isSafeSegment(poolSegment, input.platform) }).toEqual({
          poolSegment,
          safe: true,
        });
        expect({ branchSegment, safe: isSafeSegment(branchSegment, input.platform) }).toEqual({
          branchSegment,
          safe: true,
        });
        // Deterministic: the same inputs always find the same directory again.
        expect(compileWorktreePayload(input).worktreePath).toBe(worktreePath);
      })
    );
  });

  it('keeps repository and branch names that are already one safe segment', () => {
    const posixSafe = fc
      .stringMatching(/^[A-Za-z0-9._-]{1,16}$/u)
      .filter((value) => value !== '.' && value !== '..');
    // Lower-case only: Windows pool names are lower-cased. No dot, so no trailing dot either, and
    // no `--`, which Windows sanitizing collapses.
    const windowsSafe = fc
      .stringMatching(/^[a-z0-9_-]{1,16}$/u)
      .filter((value) => !WINDOWS_RESERVED.test(value) && !value.includes('--'));
    const safeCase = fc.oneof(
      fc.record({
        platform: fc.constant('posix' as const),
        worktreeRoot: fc.constantFrom('/worktrees', '/home/me/emdash/worktrees/', '/'),
        repoDirs: fc.uniqueArray(posixSafe, { minLength: 2, maxLength: 2 }),
        branches: fc.uniqueArray(posixSafe, { minLength: 2, maxLength: 2 }),
      }),
      fc.record({
        platform: fc.constant('windows' as const),
        worktreeRoot: fc.constantFrom(
          'C:\\wt',
          'D:/emdash/worktrees',
          'C:\\wt\\',
          '\\\\server\\share\\wt'
        ),
        repoDirs: fc.uniqueArray(windowsSafe, { minLength: 2, maxLength: 2 }),
        branches: fc.uniqueArray(windowsSafe, { minLength: 2, maxLength: 2 }),
      })
    );
    fc.assert(
      fc.property(safeCase, ({ platform, worktreeRoot, repoDirs, branches }) => {
        const separator = platform === 'windows' ? '\\' : '/';
        const parent = platform === 'windows' ? 'C:\\code\\' : '/home/me/code/';
        const root = worktreeRoot.replace(/[\\/]+$/u, '');
        const pools = repoDirs.map((dir) => {
          const pool = deriveWorktreePoolPath({ worktreeRoot, repoPath: `${parent}${dir}` });
          const segment = pool.slice(root.length + 1);
          expect({
            name: segment.slice(0, dir.length + 1),
            hash: segment.slice(dir.length + 1),
          }).toEqual({ name: `${dir}-`, hash: expect.stringMatching(/^[0-9a-f]{8}$/u) });
          return pool;
        });
        expect(pools[0]).not.toBe(pools[1]);
        const repoPath = `${parent}${repoDirs[0]}`;
        const worktrees = branches.map(
          (branchName) =>
            compileWorktreePayload({ worktreeRoot, repoPath, branchName }).worktreePath
        );
        expect(worktrees).toEqual(branches.map((branch) => `${pools[0]}${separator}${branch}`));
      })
    );
  });
});

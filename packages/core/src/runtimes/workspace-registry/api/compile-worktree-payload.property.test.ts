import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compileWorktreePayload, deriveWorktreePoolPath } from './compile-worktree-payload';

// Law: a worktree path is built in the target host's path semantics, whatever the desktop
// runs on and whatever the names contain. For every worktree root (POSIX `/…`, Windows
// `C:\…` or `\\server\share\…`), repository path and branch name (slashes, backslashes,
// dots, `..`, spaces, reserved device names, non-ASCII; the repository directory name is one
// segment, so the repository path stays under its own root), compileWorktreePayload returns a
// path that (1) is the root, one separator, a pool segment ending in the repository hash
// (the pool deriveWorktreePoolPath reports), one separator and one branch segment, neither
// segment empty, `.` or `..`, (2) on Windows roots uses only `\`, and (3) stays within 220
// characters on Windows roots. A Windows repository path that climbs above its drive root is
// refused ("escapes its root") by both functions, and every other one gets a path under the root.
//
// Carries the guarantee of ebb041949e and c35102d10d (remote worktree paths were built with
// the desktop's local path semantics) over to compileWorktreePayload, which replaced the code
// those fixes changed. Joining with the desktop's `path.join` fails this property.

const namePart = fc.oneof(
  fc.constantFrom('.', '..', ' ', 'con', 'NUL', 'é', ':', '*', '-', 'feature'),
  fc.stringMatching(/^[a-z0-9]{1,5}$/)
);
// A branch name may hold anything, separators and `..` included.
const branchArb = fc
  .array(fc.oneof(namePart, fc.constantFrom('/', '\\')), { minLength: 1, maxLength: 6 })
  .map((parts) => parts.join(''));
// A repository directory name: one path segment, however odd its characters.
const repoNameArb = fc
  .array(namePart, { minLength: 1, maxLength: 6 })
  .map((parts) => parts.join(''));

const rootArb = fc.oneof(
  fc.stringMatching(/^[a-z]{1,6}$/).map((s) => ({ root: `/home/${s}/worktrees`, sep: '/' })),
  fc
    .stringMatching(/^[A-Za-z]{1,6}$/)
    .map((s) => ({ root: `C:\\Users\\${s}\\worktrees`, sep: '\\' })),
  fc.stringMatching(/^[a-z]{1,6}$/).map((s) => ({ root: `\\\\server\\${s}\\wt`, sep: '\\' }))
);

describe('compileWorktreePayload (property)', () => {
  it('builds one safe segment under the pool in the root host style', () => {
    fc.assert(
      fc.property(rootArb, repoNameArb, branchArb, ({ root, sep }, repoName, branchName) => {
        const repoPath = sep === '/' ? `/src/${repoName}` : `C:\\src\\${repoName}`;
        const input = { worktreeRoot: root, repoPath, branchName };
        const { worktreePath } = compileWorktreePayload(input);
        // Under the root itself: exactly a pool segment and a branch segment follow it.
        expect(worktreePath.startsWith(`${root}${sep}`)).toBe(true);
        const segments = worktreePath.slice(root.length + 1).split(sep);
        expect(segments).toHaveLength(2);
        for (const segment of segments) {
          expect(segment.length).toBeGreaterThan(0);
          expect(['.', '..']).not.toContain(segment);
        }
        // The pool segment ends in the repository hash, and the pool is the one reported.
        expect(segments[0]).toMatch(/-[0-9a-f]{6,}$/);
        expect(deriveWorktreePoolPath(input)).toBe(`${root}${sep}${segments[0]}`);
        // A backslash is an ordinary POSIX file-name character; on Windows roots no `/`.
        if (sep === '\\') expect(worktreePath).not.toContain('/');
        if (sep === '\\') expect(worktreePath.length).toBeLessThanOrEqual(220);
      })
    );
  });

  it('refuses a Windows repository path that climbs above its drive root, and only that', () => {
    // Walks the segments after `C:` the way Windows resolves them.
    const climbsAboveRoot = (segments: string[]) => {
      let depth = 0;
      for (const segment of segments) {
        if (segment === '..') depth -= 1;
        else if (segment !== '.' && segment !== '') depth += 1;
        if (depth < 0) return true;
      }
      return false;
    };
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('..', '.', 'src', 'a b', 'con'), { minLength: 1, maxLength: 6 }),
        fc.array(fc.constantFrom('\\', '/'), { minLength: 6, maxLength: 6 }),
        branchArb,
        (segments, separators, branchName) => {
          const repoPath = `C:${segments.map((segment, i) => `${separators[i]}${segment}`).join('')}`;
          const input = { worktreeRoot: 'C:\\Users\\u\\worktrees', repoPath, branchName };
          if (climbsAboveRoot(segments)) {
            expect(() => deriveWorktreePoolPath(input)).toThrow(/escapes its root/);
            expect(() => compileWorktreePayload(input)).toThrow(/escapes its root/);
          } else {
            expect(
              compileWorktreePayload(input).worktreePath.startsWith(`${input.worktreeRoot}\\`)
            ).toBe(true);
          }
        }
      )
    );
  });
});

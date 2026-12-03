import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compileWorktreePayload, deriveWorktreePoolPath } from './compile-worktree-payload';

// Law: a worktree path is built in the target host's path semantics, whatever the desktop
// runs on and whatever the names contain. For every worktree root (POSIX `/…`, Windows
// `C:\…` or `\\server\share\…`), repository path and branch name (slashes, backslashes,
// dots, `..`, spaces, reserved device names, non-ASCII), compileWorktreePayload returns a
// path that (1) is the root, one separator, a pool segment ending in the repository hash
// (the pool deriveWorktreePoolPath reports), one separator and one branch segment, neither
// segment empty, `.` or `..`, (2) on Windows roots uses only `\`, and (3) stays within 220
// characters on Windows roots.
//
// Carries the guarantee of ebb041949e and c35102d10d (remote worktree paths were built with
// the desktop's local path semantics) over to compileWorktreePayload, which replaced the code
// those fixes changed. Joining with the desktop's `path.join` fails this property.

const nameArb = fc
  .array(
    fc.oneof(
      fc.constantFrom('/', '\\', '.', '..', ' ', 'con', 'NUL', 'é', ':', '*', '-', 'feature'),
      fc.stringMatching(/^[a-z0-9]{1,5}$/)
    ),
    { minLength: 1, maxLength: 6 }
  )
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
      fc.property(rootArb, nameArb, nameArb, ({ root, sep }, repoName, branchName) => {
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
});

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compileWorktreePayload, deriveWorktreePoolPath } from './compile-worktree-payload';

// Law: a Windows repository path that climbs above its drive root is refused ("escapes its root")
// by both compileWorktreePayload and deriveWorktreePoolPath, and every other one gets a path
// under the configured root.

const namePart = fc.oneof(
  fc.constantFrom('.', '..', ' ', 'con', 'NUL', 'é', ':', '*', '-', 'feature'),
  fc.stringMatching(/^[a-z0-9]{1,5}$/)
);
// A branch name may hold anything, separators and `..` included.
const branchArb = fc
  .array(fc.oneof(namePart, fc.constantFrom('/', '\\')), { minLength: 1, maxLength: 6 })
  .map((parts) => parts.join(''));
describe('compileWorktreePayload (property)', () => {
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

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { GitWorktreeListParseError, parseGitWorktreeList } from '#primitives/git/api';
import { expectedGitCommandError } from './errors';

/*
 * Law: for every malformed `git worktree list --porcelain -z` output (any proper prefix of
 * valid output, and arbitrary NUL-framed text), whatever the parser throws maps to a
 * `git_error` carrying its message in the Git contract, so callers get a failed result instead
 * of an unexpected exception.
 *
 * Guards:
 * - d9ef6f860f (#3540) GitWorktreeListParseError was not mapped by expectedGitCommandError,
 *   so malformed worktree output escaped Git operations as an unexpected throw.
 */

const field = fc.oneof(
  fc.constantFrom('worktree /repo', 'worktree /a b', 'HEAD 0123abcd', 'branch refs/heads/x'),
  fc.constantFrom('detached', 'bare', 'locked', 'prunable gone', ''),
  fc.string({ maxLength: 8 }).map((text) => text.replaceAll('\0', ''))
);
const validRecord = fc
  .tuple(fc.string({ minLength: 1, maxLength: 8 }), fc.constantFrom('detached', 'bare'))
  .map(([path, extra]) => `worktree /${path.replaceAll('\0', '')}\0${extra}\0\0`);
const malformed = fc.oneof(
  fc
    .tuple(fc.array(validRecord, { minLength: 1, maxLength: 3 }), fc.nat())
    .map(([records, cut]) => {
      const full = records.join('');
      return full.slice(0, cut % full.length);
    }),
  fc.array(field, { minLength: 1, maxLength: 6 }).map((fields) => fields.join('\0'))
);

describe('git worktree list error mapping properties', () => {
  it('maps every worktree list parse failure to a git_error with its message', () => {
    fc.assert(
      fc.property(malformed, (output) => {
        let thrown: unknown;
        try {
          parseGitWorktreeList(output);
          return;
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(GitWorktreeListParseError);
        expect(expectedGitCommandError(thrown)).toEqual({
          type: 'git_error',
          message: (thrown as Error).message,
        });
      })
    );
  });
});

/**
 * Property test for the remote's default branch.
 *
 * Law: for every answer `git remote show` can give for HEAD (a branch name, nested or with
 * dots and dashes, or git's `(unknown)` placeholder) and either state of the local
 * `refs/remotes/<remote>/HEAD` symbolic ref, `getDefaultBranch` returns the symbolic ref's
 * branch when it is set, otherwise the advertised branch, and null instead of a placeholder:
 * never a value that is not a branch name.
 *
 * Guards:
 * - d67bbaa3c5 fix: ignore (unknown) default branch from git remote show origin (#1713).
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { RepositoryIdentity } from '#runtimes/git/node/allocation/identity';
import { ExecError } from '#services/exec/api';
import { GitRepository } from './git-repository';

const segment = fc
  .stringMatching(/^[a-z0-9][a-z0-9._-]{0,6}[a-z0-9]$/)
  .filter((s) => !s.includes('..'));
const branch = fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => parts.join('/'));

function repositoryWith(answers: { symbolic: string | null; advertised: string }) {
  const exec = {
    exec: async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        if (answers.symbolic === null) {
          throw new ExecError('git', args, 128, '', `fatal: ref ${args[1]} is not a symbolic ref`);
        }
        return { stdout: `refs/remotes/origin/${answers.symbolic}\n`, stderr: '' };
      }
      if (args[0] === 'rev-parse') return { stdout: 'abc\n', stderr: '' };
      if (args[0] === 'remote' && args[1] === 'show') {
        return {
          stdout: `* remote origin\n  Fetch URL: https://h/o/r\n  HEAD branch: ${answers.advertised}\n`,
          stderr: '',
        };
      }
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
  };
  return new GitRepository({
    identity: {
      repositoryId: 'r',
      objectStoreId: 'o',
      gitCommonDir: '/r/.git',
      objectStoreDir: '/r/.git/objects',
    } as RepositoryIdentity,
    exec: exec as never,
  });
}

describe('GitRepository.getDefaultBranch', () => {
  it('returns a branch name or null, never a placeholder', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.option(branch, { nil: null }),
        fc.oneof(branch, fc.constant('(unknown)')),
        async (symbolic, advertised) => {
          const result = await repositoryWith({ symbolic, advertised }).getDefaultBranch('origin');
          const expected = symbolic ?? (advertised === '(unknown)' ? null : advertised);
          expect(result).toBe(expected);
        }
      )
    );
  });
});

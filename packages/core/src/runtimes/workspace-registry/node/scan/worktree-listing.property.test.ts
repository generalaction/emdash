import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { BoundExec } from '#services/exec/api';
import type { RegistryGitContext } from '../git-context';
import { listRepositoryWorktrees } from './observe-git';

// Property: the registry's worktree listing round-trips through `git worktree list
// --porcelain`. A model of git renders the listing in whichever form is asked for (NUL
// records under -z, newline records otherwise). For every list of worktrees whose
// paths contain spaces, newlines and non-ASCII, with any branch / detached / locked /
// prunable combination (lock and prune reasons included), listRepositoryWorktrees
// returns exactly those worktrees, main first, branches as short names.
//
// Guards:
// - 4cbe308519 (#3454 part): newline-split parsing truncated worktree paths containing a
//   newline and shifted every later record.

const params = { seed: 0x3454, numRuns: Number(process.env.FC_NUM_RUNS ?? 100) };

type ModelWorktree = {
  path: string;
  branch: string | null;
  locked: string | null;
  prunable: string | null;
};

const segmentArb = fc.string({
  unit: fc.oneof(fc.constantFrom(' ', '\n', 'é', '-', '.'), fc.stringMatching(/^[a-z0-9]$/)),
  minLength: 1,
  maxLength: 8,
});
const pathArb = fc
  .array(segmentArb, { minLength: 1, maxLength: 3 })
  .map((segments) => `/w/${segments.join('/')}`)
  .filter((p) => !p.split('/').some((segment) => segment === '.' || segment === '..'));
const reasonArb = fc.option(
  fc.oneof(
    fc.constant(''),
    fc.string({ maxLength: 10 }).map((s) => s.replace(/\0/g, ''))
  ),
  { nil: null }
);

const worktreeArb: fc.Arbitrary<ModelWorktree> = fc.record({
  path: pathArb,
  branch: fc.option(fc.stringMatching(/^[a-z][a-z0-9/_-]{0,10}$/), { nil: null }),
  locked: reasonArb,
  prunable: reasonArb,
});

function render(worktrees: ModelWorktree[], nul: boolean): string {
  const sep = nul ? '\0' : '\n';
  return worktrees
    .map((worktree, index) => {
      const lines = [`worktree ${worktree.path}`, `HEAD ${'a'.repeat(40)}`];
      lines.push(worktree.branch === null ? 'detached' : `branch refs/heads/${worktree.branch}`);
      if (index > 0 && worktree.locked !== null) {
        lines.push(worktree.locked === '' ? 'locked' : `locked ${worktree.locked}`);
      }
      if (index > 0 && worktree.prunable !== null) {
        lines.push(worktree.prunable === '' ? 'prunable' : `prunable ${worktree.prunable}`);
      }
      return lines.map((line) => line + sep).join('') + sep;
    })
    .join('');
}

function gitModel(worktrees: ModelWorktree[]): RegistryGitContext {
  const fail = () => {
    throw new Error('unexpected git execution');
  };
  const exec = {
    file: 'git',
    cwd: '/repo',
    exec: async (args: string[]) => {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { stdout: render(worktrees, args.includes('-z')), stderr: '' };
      }
      if (args[0] === 'rev-parse') return { stdout: '/nonexistent-common-dir\n', stderr: '' };
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
    execStreaming: fail,
    execBuffer: fail,
    spawn: fail,
    withCwd() {
      return this;
    },
  } as unknown as BoundExec;
  return { exec: () => exec } as unknown as RegistryGitContext;
}

describe('listRepositoryWorktrees (property)', () => {
  it('returns every worktree with its exact path, branch and flags', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(worktreeArb, {
          selector: (worktree) => worktree.path,
          minLength: 1,
          maxLength: 4,
        }),
        async (worktrees) => {
          const listed = await listRepositoryWorktrees(gitModel(worktrees), '/repo');
          expect(
            listed.map(({ path, branch, locked, prunable, isMain }) => ({
              path,
              branch,
              locked,
              prunable,
              isMain,
            }))
          ).toEqual(
            worktrees.map((worktree, index) => ({
              path: worktree.path,
              branch: worktree.branch,
              locked: index > 0 && worktree.locked !== null,
              prunable: index > 0 && worktree.prunable !== null,
              isMain: index === 0,
            }))
          );
        }
      ),
      params
    );
  });
});

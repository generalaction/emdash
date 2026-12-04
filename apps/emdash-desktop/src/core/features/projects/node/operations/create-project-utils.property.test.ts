/**
 * Property: the base ref stored for a new project is either the detected base ref or
 * `<R>/<D>`, and it is `<R>/<D>` exactly when the detected ref is qualified by a remote R,
 * git reports a default branch D for R, and R's branch list contains D. Every other case —
 * a local detected ref, no known default, a default missing from R (even if another remote
 * has it), a failing git call — keeps the detected ref, and resolution never throws.
 *
 * Each case is built from those facts: the generator first decides whether the detected
 * ref is remote-qualified, what git answers for the default branch, and whether R has D,
 * then constructs the detected ref and the remote branch lists to match. The expected
 * result is read from those decisions.
 *
 * Driven against the real `ensureProjectRepository` (the step of project creation whose
 * `baseRef` is stored) with a fake git runtime client: `ensureRepository` reports the
 * detected base ref, the `getDefaultBranch` verb answers for the remote it is asked about
 * with the unqualified branch name, as the git runtime does (possibly padded with
 * whitespace), and the refs snapshot lists remote branches as `refs/remotes/<R>/<name>`.
 * Every remote other than R reports a default different from R's, so asking the wrong
 * remote yields a different answer.
 *
 * Guards:
 *  - 8b83144788 (#1881) project creation stored the detected remote base ref as-is
 *    (`origin/feature/current`) instead of the remote's default branch (`origin/main`).
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { ensureProjectRepository } from './create-project-utils';

const REMOTES = ['origin', 'upstream', 'fork'] as const;
const BRANCHES = ['main', 'develop', 'trunk', 'feature/current', 'release/2.0', '2.0'] as const;
const DEFAULTS = ['main', 'develop', 'trunk', '2.0'] as const;
const LOCAL_REFS = ['main', 'develop', '/main', 'HEAD'] as const;

type DefaultAnswer =
  | { kind: 'branch'; reported: string }
  | { kind: 'none' }
  | { kind: 'failure' }
  | { kind: 'throws' };

type RemoteBranch = { remote: string; branch: string };

type Scenario = {
  detected: string;
  /** What `getDefaultBranch` answers, per remote it is asked about. */
  answers: Record<string, DefaultAnswer>;
  branches: RemoteBranch[];
  /** `<R>/<D>` when every condition for the upgrade holds, otherwise undefined. */
  upgrade: string | undefined;
};

const otherBranches = fc.uniqueArray(
  fc.record({ remote: fc.constantFrom(...REMOTES), branch: fc.constantFrom(...BRANCHES) }),
  { maxLength: 8, selector: (b) => `${b.remote}/${b.branch}` }
);

/** Detected ref qualified by remote R; R has D or not, as decided. */
const qualifiedScenario: fc.Arbitrary<Scenario> = fc
  .record({
    remote: fc.constantFrom(...REMOTES),
    detectedBranch: fc.constantFrom(...BRANCHES),
    answerKind: fc.constantFrom('branch', 'none', 'failure', 'throws'),
    defaultBranch: fc.constantFrom(...DEFAULTS),
    padding: fc.constantFrom('', ' ', '\t'),
    remoteHasDefault: fc.boolean(),
    otherDefaults: fc.array(fc.nat({ max: DEFAULTS.length - 2 }), {
      minLength: REMOTES.length,
      maxLength: REMOTES.length,
    }),
    others: otherBranches,
  })
  .map((facts): Scenario => {
    const { remote, defaultBranch, answerKind, remoteHasDefault } = facts;
    const alternatives = DEFAULTS.filter((d) => d !== defaultBranch);
    const isDefault = (b: RemoteBranch) => b.remote === remote && b.branch === defaultBranch;
    const branches = facts.others.filter((b) => !isDefault(b));
    if (remoteHasDefault) branches.push({ remote, branch: defaultBranch });
    const answer: DefaultAnswer =
      answerKind === 'branch'
        ? { kind: 'branch', reported: `${facts.padding}${defaultBranch}${facts.padding}` }
        : { kind: answerKind };
    const answers = Object.fromEntries(
      REMOTES.map((r, i): [string, DefaultAnswer] => [
        r,
        r === remote ? answer : { kind: 'branch', reported: alternatives[facts.otherDefaults[i]] },
      ])
    );
    return {
      detected: `${remote}/${facts.detectedBranch}`,
      answers,
      branches,
      upgrade:
        answerKind === 'branch' && remoteHasDefault ? `${remote}/${defaultBranch}` : undefined,
    };
  });

/** Unqualified local detected ref: never upgraded, whatever git reports. */
const localScenario: fc.Arbitrary<Scenario> = fc
  .record({
    detected: fc.constantFrom(...LOCAL_REFS),
    reported: fc.constantFrom(...DEFAULTS),
    branches: otherBranches,
  })
  .map(({ detected, reported, branches }): Scenario => ({
    detected,
    answers: Object.fromEntries(REMOTES.map((r) => [r, { kind: 'branch', reported }])),
    branches,
    upgrade: undefined,
  }));

function fakeGit({ detected, answers, branches }: Scenario) {
  return {
    ensureRepository: async () => ({
      success: true,
      data: { rootPath: hostPathFromNative('/repo'), baseRef: detected },
    }),
    repository: {
      getDefaultBranch: async ({ remote }: { remote: string }) => {
        const answer = answers[remote];
        if (!answer) throw new Error(`unknown remote ${remote}`);
        if (answer.kind === 'throws') throw new Error('git exploded');
        if (answer.kind === 'failure') {
          return { success: false, error: { type: 'git-error', message: 'no remote HEAD' } };
        }
        return {
          success: true,
          data: { branch: answer.kind === 'branch' ? answer.reported : null },
        };
      },
      model: {
        state: () => ({
          snapshot: async () => ({
            data: {
              branches: branches.map(({ remote, branch }) => ({
                type: 'remote',
                ref: `refs/remotes/${remote}/${branch}`,
                remote: { name: remote, url: `git@example.com:${remote}/repo.git` },
                oid: '0'.repeat(40),
              })),
            },
          }),
        }),
      },
    },
  } as never;
}

describe('ensureProjectRepository base ref (property)', () => {
  it('stores the remote default branch exactly when the detected remote has it', async () => {
    await fc.assert(
      fc.asyncProperty(fc.oneof(qualifiedScenario, localScenario), async (scenario) => {
        const result = await ensureProjectRepository(fakeGit(scenario), '/repo');
        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.data.baseRef).toBe(scenario.upgrade ?? scenario.detected);
      })
    );
  });
});

/**
 * Property test for when the Branch Commits section is shown.
 *
 * Law: for every commit range (or none), commit count (or none) and load failure flag, the
 * section is shown iff a range exists and either the count failed to load or the branch has at
 * least one commit ahead. A branch that is behind or level with its base never shows it.
 *
 * Guards:
 * - a41bcd5fa3 fix: content when branch is behind (#2792).
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { shouldShowBranchCommits, type CommitRange } from './use-commits';

vi.mock('@core/features/source-control/api/browser/client', () => ({
  checkoutSelector: (workspaceId: string) => ({ workspaceId }),
  getSourceControlClient: async () => ({}),
}));

const range: fc.Arbitrary<CommitRange | undefined> = fc.option(
  fc.record({
    source: fc.constantFrom('pull-request' as const, 'branch' as const),
    baseRefOid: fc.stringMatching(/^[0-9a-f]{40}$/),
    headRefOid: fc.stringMatching(/^[0-9a-f]{40}$/),
  }),
  { nil: undefined }
);

describe('shouldShowBranchCommits', () => {
  it('shows the section iff there is a range and commits ahead or an unknown count', () => {
    fc.assert(
      fc.property(
        range,
        fc.option(fc.nat(5), { nil: undefined }),
        fc.boolean(),
        (r, count, unavailable) => {
          const expected = r !== undefined && (unavailable || (count ?? 0) > 0);
          expect(shouldShowBranchCommits(r, count, unavailable)).toBe(expected);
        }
      )
    );
  });
});

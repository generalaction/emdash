/**
 * Property test for the merge controls offered for a pull request.
 *
 * Law, for every pull request (any provider, status, draft flag, merge state, check summary and
 * checks):
 * - merging is offered only for an open, non-draft pull request whose merge state is CLEAN;
 * - bypassing requirements is offered only for an open, non-draft GitHub pull request that is
 *   BEHIND, BLOCKED, HAS_HOOKS or UNSTABLE;
 * - an UNSTABLE pull request whose checks are only skipped or cancelled is never shown as
 *   having passing checks.
 *
 * Guards:
 * - d3a8302aa6 feat: prevent MergePrSection from rendering for closed pull requests (#1083).
 * - 56fc48a01d fix(pr): avoid treating skipped checks as passing (#2394).
 */
import type { PullRequest, PullRequestCheck } from '@emdash/plugins/pull-requests/schemas';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { computeMergeUiState } from './merge-ui-state';

const check = fc.record({
  id: fc.uuid(),
  name: fc.constant('ci'),
  status: fc.constantFrom('COMPLETED', 'IN_PROGRESS', 'QUEUED'),
  conclusion: fc.constantFrom('SUCCESS', 'FAILURE', 'SKIPPED', 'CANCELLED', 'NEUTRAL', null),
});

const pr = fc
  .record({
    provider: fc.constantFrom('github', 'gitlab'),
    status: fc.constantFrom('open', 'closed', 'merged'),
    isDraft: fc.boolean(),
    mergeStateStatus: fc.constantFrom(
      'CLEAN',
      'DIRTY',
      'BEHIND',
      'BLOCKED',
      'HAS_HOOKS',
      'UNSTABLE',
      'UNKNOWN',
      null
    ),
    checkSummary: fc.constantFrom(
      'SUCCESS',
      'FAILURE',
      'ERROR',
      'PENDING',
      'EXPECTED',
      null,
      undefined
    ),
    checks: fc.array(check, { maxLength: 4 }),
  })
  .map((fields) => fields as unknown as PullRequest);

describe('computeMergeUiState', () => {
  it('offers merge and bypass only where they apply', () => {
    fc.assert(
      fc.property(pr, (p) => {
        const state = computeMergeUiState(p);
        const openReady = p.status === 'open' && !p.isDraft;
        expect(state.canMerge).toBe(openReady && p.mergeStateStatus === 'CLEAN');
        const bypassable = ['BEHIND', 'BLOCKED', 'HAS_HOOKS', 'UNSTABLE'].includes(
          p.mergeStateStatus ?? ''
        );
        expect(state.canBypassRequirements).toBe(
          openReady && p.provider !== 'gitlab' && bypassable
        );
      })
    );
  });

  it('never calls skipped or cancelled checks passing', () => {
    const skippedOnly = fc.array(
      check.map((c) => ({
        ...c,
        status: 'COMPLETED',
        conclusion: c.conclusion === 'CANCELLED' ? 'CANCELLED' : 'SKIPPED',
      })),
      { maxLength: 4 }
    );
    fc.assert(
      fc.property(pr, skippedOnly, (p, checks) => {
        const state = computeMergeUiState({
          ...p,
          status: 'open',
          isDraft: false,
          mergeStateStatus: 'UNSTABLE',
          checkSummary: undefined,
          checks: checks as unknown as PullRequestCheck[],
        });
        expect(state.title).not.toMatch(/passing, but/);
      })
    );
  });
});

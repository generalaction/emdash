import { describe, expect, it } from 'vitest';
import { branchLossWarning } from './delete-task-warnings';

const one = [{ taskId: 'a', taskName: 'Alpha' }];
const two = [...one, { taskId: 'b', taskName: 'Beta' }];

describe('branchLossWarning', () => {
  it.each([0, null, undefined])('stays quiet for a count of %s', (branchOnlyCommits) => {
    expect(branchLossWarning([{ taskId: 'a', branchOnlyCommits }], one)).toBeNull();
  });

  it('states how many commits one task loses', () => {
    expect(branchLossWarning([{ taskId: 'a', branchOnlyCommits: 3 }], one)).toBe(
      '"Alpha" has 3 commits on no other branch or remote. Deleting the branch loses them.'
    );
    expect(branchLossWarning([{ taskId: 'a', branchOnlyCommits: 1 }], one)).toBe(
      '"Alpha" has 1 commit on no other branch or remote. Deleting the branch loses it.'
    );
  });

  it('names only the tasks that lose commits in a bulk delete', () => {
    expect(
      branchLossWarning(
        [
          { taskId: 'a', branchOnlyCommits: 0 },
          { taskId: 'b', branchOnlyCommits: 2 },
        ],
        two
      )
    ).toBe('Deleting the branches loses commits that are on no other branch or remote: "Beta"');
  });
});

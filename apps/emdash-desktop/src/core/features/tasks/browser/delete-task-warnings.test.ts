import { describe, expect, it } from 'vitest';
import { branchLossWarning } from './delete-task-warnings';

const one = [{ taskId: 'a', taskName: 'Alpha' }];
const two = [...one, { taskId: 'b', taskName: 'Beta' }];

describe('branchLossWarning', () => {
  it.each([{ commits: 0, taskIds: [] }, null, undefined])('stays quiet for %j', (loss) => {
    expect(branchLossWarning(loss, one)).toBeNull();
  });

  it('states how many commits one task loses', () => {
    expect(branchLossWarning({ commits: 3, taskIds: ['a'] }, one)).toBe(
      '"Alpha" has 3 commits on no other branch or remote. Deleting the branch loses them.'
    );
    expect(branchLossWarning({ commits: 1, taskIds: ['a'] }, one)).toBe(
      '"Alpha" has 1 commit on no other branch or remote. Deleting the branch loses it.'
    );
  });

  it('gives the total and names the tasks that lose commits in a bulk delete', () => {
    expect(branchLossWarning({ commits: 2, taskIds: ['b'] }, two)).toBe(
      'Deleting the branches loses 2 commits found on no other branch or remote: "Beta"'
    );
    expect(branchLossWarning({ commits: 3, taskIds: ['a', 'b'] }, two)).toBe(
      'Deleting the branches loses 3 commits found on no other branch or remote: "Alpha", "Beta"'
    );
  });
});

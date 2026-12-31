import type { TaskDeletePreflightItem } from '@core/primitives/tasks/api';

/** What deleting the branches loses for good, or null when nothing is known to be lost. */
export function branchLossWarning(
  branchTasks: ReadonlyArray<Pick<TaskDeletePreflightItem, 'taskId' | 'branchOnlyCommits'>>,
  tasks: ReadonlyArray<{ taskId: string; taskName: string }>
): string | null {
  const losing = branchTasks.filter((t) => (t.branchOnlyCommits ?? 0) > 0);
  if (losing.length === 0) return null;
  const nameOf = (taskId: string) =>
    `"${tasks.find((task) => task.taskId === taskId)?.taskName ?? taskId}"`;
  if (tasks.length === 1) {
    const count = losing[0]!.branchOnlyCommits!;
    return (
      `${nameOf(losing[0]!.taskId)} has ${count} ${count === 1 ? 'commit' : 'commits'} on no ` +
      `other branch or remote. Deleting the branch loses ${count === 1 ? 'it' : 'them'}.`
    );
  }
  const names = losing.map((t) => nameOf(t.taskId)).join(', ');
  return `Deleting the branches loses commits that are on no other branch or remote: ${names}`;
}

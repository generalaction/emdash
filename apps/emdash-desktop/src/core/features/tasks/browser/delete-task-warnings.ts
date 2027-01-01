import type { DeletePreflightResult } from '@core/primitives/tasks/api';

export function branchLossWarning(
  loss: DeletePreflightResult['branchLoss'],
  tasks: ReadonlyArray<{ taskId: string; taskName: string }>
): string | null {
  if (!loss || loss.commits === 0) return null;
  const nameOf = (taskId: string) =>
    `"${tasks.find((task) => task.taskId === taskId)?.taskName ?? taskId}"`;
  const commits = `${loss.commits} ${loss.commits === 1 ? 'commit' : 'commits'}`;
  if (tasks.length === 1) {
    return (
      `${nameOf(tasks[0]!.taskId)} has ${commits} on no other branch or remote. ` +
      `Deleting the branch loses ${loss.commits === 1 ? 'it' : 'them'}.`
    );
  }
  const names = loss.taskIds.map(nameOf).join(', ');
  return `Deleting the branches loses ${commits} found on no other branch or remote: ${names}`;
}

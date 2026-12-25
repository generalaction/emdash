import { toast } from '@emdash/ui/react/primitives';
import type { TaskManagerStore } from '@core/features/tasks/api/browser/stores/task-manager';

export function archiveTasks(taskManager: TaskManagerStore, taskIds: string[]): Promise<void> {
  return applyToTasks('archive', taskIds, (id) => taskManager.archiveTask(id));
}

export function restoreTasks(taskManager: TaskManagerStore, taskIds: string[]): Promise<void> {
  return applyToTasks('restore', taskIds, (id) => taskManager.restoreTask(id));
}

/** Runs one action per task and reports all failures in a single toast. */
async function applyToTasks(
  action: 'archive' | 'restore',
  taskIds: string[],
  apply: (id: string) => Promise<void>
): Promise<void> {
  const results = await Promise.allSettled(taskIds.map(apply));
  const failures = results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason as unknown] : []
  );
  if (failures.length === 0) return;
  const [first] = failures;
  toast.error(
    failures.length === 1
      ? `Could not ${action} task`
      : `Could not ${action} ${failures.length} tasks`,
    { description: first instanceof Error ? first.message : String(first) }
  );
}

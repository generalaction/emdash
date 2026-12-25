import type { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';

export function resolveTask(
  taskSessions: Pick<TaskSessionManager, 'getTask'>,
  _projectId: string,
  taskId: string
) {
  return taskSessions.getTask(taskId) ?? null;
}

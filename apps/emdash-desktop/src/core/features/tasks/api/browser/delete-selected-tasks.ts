import { getProjectViewStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { getTaskManagerStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { openModal } from '@core/manifests/browser/modal-api';

export function selectedTaskCount(projectId: string | undefined): number {
  if (!projectId) return 0;
  return getProjectViewStore(projectId)?.taskView.count ?? 0;
}

export async function deleteSelectedTasks(projectId: string): Promise<void> {
  const taskManager = getTaskManagerStore(projectId);
  const taskView = getProjectViewStore(projectId)?.taskView;
  if (!taskManager || !taskView) return;

  const selectedTasks = taskView.visibleSelectedIds.flatMap((id) => {
    const task = taskManager.tasks.get(id);
    return task ? [{ taskId: task.data.id, taskName: task.data.name }] : [];
  });
  if (selectedTasks.length === 0) return;

  const outcome = await openModal('deleteTaskModal', {
    projectId,
    tasks: selectedTasks,
  });
  if (!outcome.success) return;

  const { deleteWorktree, deleteBranch, deleteConversations } = outcome.data;
  // Exactly the tasks the user confirmed, whatever the list shows by now.
  const taskIds = selectedTasks.map((task) => task.taskId);
  try {
    await taskManager.deleteTasks(taskIds, {
      deleteWorktree,
      deleteBranch,
      deleteConversations,
    });
  } finally {
    // Only tasks that could not be deleted are left to select.
    taskView.selectAll(taskIds.filter((id) => taskManager.tasks.has(id)));
  }
}

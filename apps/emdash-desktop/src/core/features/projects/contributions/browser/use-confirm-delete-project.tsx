import { toast } from '@emdash/ui/react/primitives';
import { getAutomationsClient } from '@core/features/automations/api/browser/client';
import { getProjectManagerStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import type { Automation } from '@core/primitives/automations/api';

/** `null` when the automations could not be listed. */
async function listProjectAutomations(projectId: string): Promise<Automation[] | null> {
  return getAutomationsClient()
    .then((client) => client.list({ projectId }))
    .catch(() => null);
}

function deleteProjectDescription(projectLabel: string, automations: Automation[] | null) {
  const summary = `"${projectLabel}" will be deleted from Emdash. The project folder stays on disk. Worktrees Emdash created for this project's tasks are deleted, including any uncommitted changes in them.`;
  if (automations === null) {
    return (
      <div className="space-y-3">
        <p>{summary}</p>
        <p className="text-foreground-muted">
          Emdash could not check automations for this project. Any that use it will be detached and
          will not run until attached to another project.
        </p>
      </div>
    );
  }
  if (automations.length === 0) {
    return summary;
  }

  return (
    <div className="space-y-3">
      <p>{summary}</p>
      <div className="space-y-2">
        <p className="text-foreground-muted">
          {automations.length === 1 ? 'This automation' : 'These automations'} will be detached from
          the project and will not run until attached to another project:
        </p>
        <ul className="max-h-32 space-y-1 overflow-auto rounded-md border border-border bg-background-secondary p-2 text-sm">
          {automations.map((automation) => (
            <li key={automation.id} className="truncate">
              {automation.name}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export function useConfirmDeleteProject() {
  const openConfirmDeleteProject = useOpenModal('confirmActionModal');

  return async ({
    projectId,
    projectLabel,
    onDeleted,
  }: {
    projectId: string;
    projectLabel: string;
    onDeleted?: () => void;
  }) => {
    const automations = await listProjectAutomations(projectId);

    const outcome = await openConfirmDeleteProject({
      title: 'Delete project',
      description: deleteProjectDescription(projectLabel, automations),
      confirmLabel: 'Delete',
    });
    if (!outcome.success) return;
    try {
      await getProjectManagerStore().deleteProject(projectId);
    } catch (error) {
      toast.error(`Could not delete "${projectLabel}"`, {
        description: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    onDeleted?.();
  };
}

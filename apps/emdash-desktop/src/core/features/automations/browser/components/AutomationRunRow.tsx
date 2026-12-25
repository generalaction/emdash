import type { AutomationRun } from '@emdash/core/runtimes/automations/api';
import { toast } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { isAutomationRunAdoptable } from '@core/features/automations/api/automation-run';
import { useAutomationRunActions } from '@core/features/automations/browser/use-automation-run-actions';
import { taskAgentStatus } from '@core/features/conversations/api/browser/conversation-selectors';
import {
  getRegisteredTaskData,
  getTaskIdForAutomationRun,
  getTaskStore,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import { cn } from '@core/primitives/styling/browser/cn';
import { formatAutomationError } from '../automation-run-format';
import { RunMetaLine } from './RunMetaLine';
import { TaskDataLine } from './TaskDataLine';
import { TaskPlaceholder } from './TaskPlaceholder';

interface AutomationRunRowProps {
  automationId: string;
  projectId: string | null;
  run: AutomationRun;
}

export const AutomationRunRow = observer(function AutomationRunRow({
  automationId,
  projectId,
  run,
}: AutomationRunRowProps) {
  const { navigate } = useNavigate();
  const { adoptRun, isAdopting, runtimeAvailable } = useAutomationRunActions(
    automationId,
    projectId
  );

  const taskId = projectId ? getTaskIdForAutomationRun(projectId, run.id) : null;
  const taskStore = taskId && projectId ? getTaskStore(projectId, taskId) : undefined;
  const task = taskId && projectId ? getRegisteredTaskData(projectId, taskId) : undefined;
  const interactive = Boolean(
    projectId &&
    ((taskId && !task?.archivedAt) ||
      (!taskId && runtimeAvailable && isAutomationRunAdoptable(run) && !isAdopting))
  );
  const agentStatus = taskStore ? taskAgentStatus(taskStore) : null;
  const displayTime = run.startedAt ?? run.finishedAt;
  const missedDeadline = run.error?.code === 'deadline_exceeded';
  const displayName = run.generatedName;

  async function handleOpenTask() {
    if (!projectId || !interactive) return;
    try {
      const adopted = taskId ? { taskId, projectId } : await adoptRun(run.id);
      navigate(taskViewDef(adopted));
    } catch (error) {
      toast.error('Could not open automation run', {
        description: formatAutomationError(error),
      });
    }
  }

  return (
    <div
      className={cn(
        'group relative flex cursor-pointer flex-col px-2 py-2 transition-colors',
        interactive ? 'hover:bg-background-2' : 'cursor-default opacity-70'
      )}
      role="button"
      tabIndex={interactive ? 0 : -1}
      onClick={interactive ? () => void handleOpenTask() : undefined}
      onKeyDown={
        interactive
          ? (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              void handleOpenTask();
            }
          : undefined
      }
      aria-label={
        taskStore
          ? `Open ${taskStore.displayName}`
          : displayName
            ? `Open ${displayName}`
            : 'Open run'
      }
      aria-disabled={!interactive}
    >
      {taskStore ? (
        <TaskDataLine task={taskStore} agentStatus={agentStatus} missedDeadline={missedDeadline} />
      ) : (
        <TaskPlaceholder name={displayName} />
      )}
      <RunMetaLine
        displayTime={displayTime}
        triggerKind={run.triggerKind}
        runStatus={run.status}
        error={run.error}
      />
    </div>
  );
});

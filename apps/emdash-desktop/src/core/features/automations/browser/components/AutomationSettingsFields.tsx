import { Field, Label } from '@emdash/ui/react/primitives';
import { CronPicker } from '@core/features/automations/browser/CronPicker/CronPicker';
import { ProjectSelector } from '@core/features/tasks/contributions/browser/project-selector';
import { ConversationField } from '@core/features/tasks/contributions/browser/task-config/conversation-field';
import { TaskConfigProvider } from '@core/features/tasks/contributions/browser/task-config/task-config-context';
import { TaskConfigPanel } from '@core/features/tasks/contributions/browser/task-config/task-config-panel';
import { TaskStateProvider } from '@core/features/tasks/contributions/browser/task-config/task-state-context';
import { WorkspaceSettingsSection } from '@core/features/tasks/contributions/browser/task-config/workspace-settings-section';
import type { AutomationFormState } from '../useAutomationFormState';

interface AutomationSettingsFieldsProps {
  state: AutomationFormState;
  onCronExprChange: (expr: string) => void;
  onPromptBlur?: () => void;
  error?: string | null;
  disabled?: boolean;
}

export function AutomationSettingsFields({
  state,
  onCronExprChange,
  onPromptBlur,
  error,
  disabled = false,
}: AutomationSettingsFieldsProps) {
  const {
    initialConversation,
    cronExpr,
    workspaceConfig,
    effectiveProjectId,
    isUnborn,
    hasRepository,
    setProjectId,
  } = state;

  return (
    <fieldset disabled={disabled} className="contents">
      <Field.Group>
        <Field.Root>
          <Label>Project</Label>
          <ProjectSelector
            value={effectiveProjectId}
            onChange={(nextProjectId) => setProjectId(nextProjectId)}
          />
        </Field.Root>
        <Field.Root>
          <Label>Schedule</Label>
          <CronPicker value={cronExpr} onChange={onCronExprChange} />
        </Field.Root>
        <TaskStateProvider
          workspaceConfig={workspaceConfig}
          initialConversation={initialConversation}
          projectId={effectiveProjectId}
          isUnborn={isUnborn}
          hasRepository={hasRepository}
          hasPR={false}
          includeIssueContextByDefault={false}
        >
          <TaskConfigProvider showPrPresets={false} autoBranchName={true}>
            <TaskConfigPanel
              tabs={[
                {
                  value: 'prompt',
                  label: 'Prompt',
                  content: (
                    <ConversationField
                      onPromptBlur={onPromptBlur}
                      textareaClassName="min-h-40"
                      placeholder="Add a prompt to the automation..."
                      requirePromptDelivery={true}
                    />
                  ),
                },
                {
                  value: 'workspace',
                  label: 'Workspace Settings',
                  content: <WorkspaceSettingsSection defaultOpen={true} />,
                },
              ]}
            />
          </TaskConfigProvider>
        </TaskStateProvider>
      </Field.Group>

      {error && <p className="text-xs text-destructive">{error}</p>}
    </fieldset>
  );
}

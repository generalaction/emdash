import { SettingsRow } from '@emdash/ui/react/patterns';
import { Switch, Tooltip } from '@emdash/ui/react/primitives';
import { Info } from 'lucide-react';
import React from 'react';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { useTaskSettings } from '@core/features/tasks/api/browser/hooks/useTaskSettings';
import type { TaskSettings } from '@core/primitives/app-settings/api';
import { detectPlatformContext } from '@core/primitives/keybindings/api';
import { ResetToDefaultButton } from './ResetToDefaultButton';

function InfoTooltip({ label, content }: { label: string; content: React.ReactNode }) {
  return (
    <Tooltip.Provider delay={150}>
      <Tooltip.Root>
        <Tooltip.Trigger
          render={
            <button
              type="button"
              className="inline-flex h-4 w-4 items-center justify-center text-muted-foreground hover:text-foreground"
              aria-label={label}
            >
              <Info className="h-3.5 w-3.5" />
            </button>
          }
        />
        <Tooltip.Content side="top" className="max-w-xs text-xs">
          {content}
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function TaskSettingToggleRow({
  field,
  title,
  description,
  defaultLabel,
}: {
  field: keyof TaskSettings;
  title: React.ReactNode;
  description: string;
  defaultLabel: 'on' | 'off';
}) {
  const taskSettings = useTaskSettings();
  const disabled = taskSettings.loading || taskSettings.saving;

  return (
    <SettingsRow
      label={title}
      description={description}
      control={
        <>
          <ResetToDefaultButton
            visible={taskSettings.isFieldOverridden(field)}
            defaultLabel={defaultLabel}
            onReset={() => taskSettings.resetField(field)}
            disabled={disabled}
          />
          <Switch
            checked={taskSettings[field]}
            disabled={disabled}
            onCheckedChange={(next) => taskSettings.update({ [field]: next })}
          />
        </>
      }
    />
  );
}

export const AutoGenerateTaskNamesRow: React.FC = () => (
  <TaskSettingToggleRow
    field="autoGenerateName"
    title="Auto-generate task names"
    description="Automatically suggests a task name when creating a new task."
    defaultLabel="on"
  />
);

export const AutoTrustWorktreesRow: React.FC = () => (
  <TaskSettingToggleRow
    field="autoTrustWorktrees"
    title={
      <div className="flex items-center gap-1.5">
        Auto-trust worktree directories
        <InfoTooltip
          label="More info about auto-trust worktrees"
          content="For agents that support workspace trust, Emdash writes trust entries before launching."
        />
      </div>
    }
    description="Skip the folder trust prompt in supported CLIs for new tasks."
    defaultLabel="on"
  />
);

export const CreateBranchAndWorktreeRow: React.FC = () => (
  <TaskSettingToggleRow
    field="createBranchAndWorktree"
    title="Create branch and worktree by default"
    description="Start new From Branch tasks in a dedicated task branch and worktree unless changed in the task modal."
    defaultLabel="on"
  />
);

export const DeleteBranchByDefaultRow: React.FC = () => (
  <TaskSettingToggleRow
    field="deleteBranchByDefault"
    title="Delete branch by default"
    description="Preselect the delete branch option when deleting tasks with a deletable task branch."
    defaultLabel="off"
  />
);

export const PreserveTaskNameCapitalizationRow: React.FC = () => (
  <TaskSettingToggleRow
    field="preserveNameCapitalization"
    title="Preserve task name capitalization"
    description="Keep uppercase letters in generated and manually entered task names. Defaults to lowercase."
    defaultLabel="off"
  />
);

export const IncludeIssueContextByDefaultRow: React.FC = () => (
  <TaskSettingToggleRow
    field="includeIssueContextByDefault"
    title="Include issue context by default"
    description="Add the selected issue to the initial agent prompt when creating a task from an issue."
    defaultLabel="on"
  />
);

export const EnableTmuxRow: React.FC = () => {
  const {
    value: projects,
    update,
    isLoading: loading,
    isSaving: saving,
    isFieldOverridden,
    resetField,
  } = useAppSettingsKey('project');

  const tmuxByDefault = projects?.tmuxByDefault ?? false;
  const tmuxSupported = detectPlatformContext().os !== 'windows';

  return (
    <SettingsRow
      label="Enable tmux"
      description={
        tmuxSupported
          ? 'Run agent sessions and terminals in tmux sessions by default.'
          : 'tmux is unavailable for Windows sessions. Your stored preference is preserved.'
      }
      control={
        <>
          <ResetToDefaultButton
            visible={isFieldOverridden('tmuxByDefault')}
            defaultLabel="off"
            onReset={() => resetField('tmuxByDefault')}
            disabled={loading || saving || !tmuxSupported}
          />
          <Switch
            checked={tmuxSupported ? tmuxByDefault : false}
            disabled={loading || saving || !tmuxSupported}
            onCheckedChange={(checked) => update({ tmuxByDefault: checked })}
          />
        </>
      }
    />
  );
};

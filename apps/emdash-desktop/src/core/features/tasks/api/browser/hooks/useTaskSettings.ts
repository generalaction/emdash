import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import type { TaskSettings } from '@core/primitives/app-settings/api';

export interface TaskSettingsModel extends TaskSettings {
  loading: boolean;
  saving: boolean;
  isFieldOverridden: (field: keyof TaskSettings) => boolean;
  update: (partial: Partial<TaskSettings>) => void;
  resetField: (field: keyof TaskSettings) => void;
}

export function useTaskSettings(): TaskSettingsModel {
  const {
    value: tasks,
    isLoading: loading,
    isSaving: saving,
    isFieldOverridden,
    update,
    resetField,
  } = useAppSettingsKey('tasks');

  return {
    autoGenerateName: tasks?.autoGenerateName ?? false,
    autoTrustWorktrees: tasks?.autoTrustWorktrees ?? false,
    createBranchAndWorktree: tasks?.createBranchAndWorktree ?? true,
    deleteBranchByDefault: tasks?.deleteBranchByDefault ?? false,
    preserveNameCapitalization: tasks?.preserveNameCapitalization ?? false,
    includeIssueContextByDefault: tasks?.includeIssueContextByDefault ?? true,
    loading,
    saving,
    isFieldOverridden,
    update,
    resetField,
  };
}

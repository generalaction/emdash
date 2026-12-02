import { useEffect, useRef } from 'react';
import type { Automation } from '@core/primitives/automations/api';
import type { TriggerConfig } from '@core/primitives/automations/api';
import { assertValidCronTrigger } from '@core/primitives/automations/api';
import { formatAutomationError } from './automation-run-format';
import { useAutomationTargetAvailability, useUpdateAutomation } from './use-automations';
import { useAutomationFormState } from './useAutomationFormState';

export type AutomationSettingsAutoSave = ReturnType<typeof useAutomationSettingsAutoSave>;

export function useAutomationSettingsAutoSave(automation: Automation, editable = true) {
  const formState = useAutomationFormState(automation);
  const update = useUpdateAutomation();

  const {
    effectiveProjectId,
    prompt,
    provider,
    model,
    triggerConfig,
    cronTz,
    canSave,
    saveBlockedReason,
    buildTaskConfig,
    name,
    workspaceConfig,
    initialConversation: { autoApprove, useChatUi, options },
  } = formState;
  const availability = useAutomationTargetAvailability(effectiveProjectId);

  function savePatch() {
    if (!editable) return;
    if (!effectiveProjectId || !provider) return;
    const taskConfig = buildTaskConfig(effectiveProjectId);
    const conversationConfig = formState.buildConversationConfig();
    if (!taskConfig || !conversationConfig) return;
    try {
      assertValidCronTrigger(triggerConfig);
    } catch {
      return;
    }
    if (!name.trim() || !prompt.trim()) return;
    void update.mutateAsync({
      id: automation.id,
      patch: {
        triggerConfig,
        conversationConfig,
        taskConfig,
        projectId: effectiveProjectId,
      },
    });
  }

  function setCronExpr(expr: string) {
    formState.setCronExpr(expr);
    if (!editable) return;
    // The schedule needs nothing else from the form, so save it on its own:
    // an invalid form neither holds it back nor gets its fallback workspace
    // config saved along with it.
    const nextTrigger: TriggerConfig = { expr, tz: cronTz };
    try {
      assertValidCronTrigger(nextTrigger);
    } catch {
      return;
    }
    void update.mutateAsync({ id: automation.id, patch: { triggerConfig: nextTrigger } });
  }

  // These controls live inside the initialConversation sub-hook. Persist changes
  // immediately, including toggles that do not trigger prompt blur.
  const selectionKey = JSON.stringify([
    effectiveProjectId,
    provider,
    model,
    autoApprove,
    useChatUi,
    options,
  ]);
  const previousSelection = useRef(selectionKey);
  useEffect(() => {
    if (previousSelection.current === selectionKey || !editable || !canSave) return;
    previousSelection.current = selectionKey;
    savePatch();
    // Other fields use action-at-change-site.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [selectionKey, editable, canSave]);

  // Workspace config changes (preset, branch name, sandbox toggle, etc.) are not
  // interceptable at the setter level because they go through useWorkspaceConfig
  // internals. Serialize the resolved config to a stable primitive key and auto-save
  // whenever it changes, mirroring the provider effect above.
  // Arm only after the project settings load: until then the generated branch
  // name uses the app prefix, and the switch to the project prefix is not an edit.
  const resolvedConfigKey = JSON.stringify(workspaceConfig.resolvedConfig);
  const branchPrefixPending = workspaceConfig.branchNameState.branchPrefixPending;
  const armedWorkspaceKey = useRef<string | null>(null);
  useEffect(() => {
    if (branchPrefixPending) return;
    if (armedWorkspaceKey.current === null) {
      armedWorkspaceKey.current = resolvedConfigKey;
      return;
    }
    if (armedWorkspaceKey.current === resolvedConfigKey) return;
    armedWorkspaceKey.current = resolvedConfigKey;
    if (editable && canSave) savePatch();
    // oxlint-disable-next-line react/exhaustive-deps
  }, [resolvedConfigKey, branchPrefixPending]);

  function handlePromptBlur() {
    if (editable && canSave) savePatch();
  }

  function handleNameBlur() {
    if (!editable) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === automation.name) return;
    void update.mutateAsync({ id: automation.id, patch: { name: trimmed } });
  }

  const saveError = update.error
    ? formatAutomationError(update.error)
    : availability.data?.available === false
      ? availability.data.reason
      : // Edits other than the schedule autosave only while the form can be
        // saved; say why they stopped.
        (saveBlockedReason ?? null);

  return {
    formState,
    setCronExpr,
    handlePromptBlur,
    handleNameBlur,
    isSaving: update.isPending,
    saveError,
  };
}

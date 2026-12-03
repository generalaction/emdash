import { useEffect, useRef, useState } from 'react';
import type { Automation } from '@core/primitives/automations/api';
import type { TriggerConfig, UpdateAutomationPatch } from '@core/primitives/automations/api';
import { assertValidCronTrigger } from '@core/primitives/automations/api';
import { formatAutomationError } from './automation-run-format';
import { useAutomationTargetAvailability, useUpdateAutomation } from './use-automations';
import { useAutomationFormState, type AutomationFormState } from './useAutomationFormState';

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

  // Focus leaving the prompt is not an edit: blur saves only a prompt that
  // differs from the one last saved (the stored one until this view saves), so a
  // blur while a save is in flight sends nothing more. A failed save of any kind
  // (the whole form, the schedule, the name) forgets it, so the next blur saves the
  // whole form again, which carries every field, and retries what failed.
  const savedPrompt = useRef(automation.conversationConfig?.prompt?.trim());
  const formSaves = useRef(0);

  function send(patch: UpdateAutomationPatch, wholeForm: boolean) {
    // Only a later save of the whole form supersedes a failed one: it carries
    // every field, so its own outcome decides.
    const attempt = wholeForm ? ++formSaves.current : formSaves.current;
    update.mutateAsync({ id: automation.id, patch }).catch(() => {
      if (attempt === formSaves.current) savedPrompt.current = undefined;
    });
  }

  function savePatch() {
    if (!editable) return;
    if (!effectiveProjectId || !provider) return;
    const taskConfig = buildTaskConfig(effectiveProjectId);
    const conversationConfig = formState.buildConversationConfig();
    // canSave covers these, the schedule included, and says why when they fail.
    if (!taskConfig || !conversationConfig || !name.trim() || !prompt.trim()) return;
    savedPrompt.current = conversationConfig.prompt;
    send(
      {
        name: name.trim(),
        triggerConfig,
        conversationConfig,
        taskConfig,
        projectId: effectiveProjectId,
      },
      true
    );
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
    send({ triggerConfig: nextTrigger }, false);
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

  // Workspace config changes (preset, branch, push toggle, etc.) resolve inside
  // useWorkspaceConfig. Serialize the resolved config to a stable primitive key,
  // like the selection above.
  // Automations name a new branch when they run and never use the generated
  // name, which changes when the project branch prefix loads. Leave it out, so
  // only a real edit changes the key.
  const { resolvedConfig } = workspaceConfig;
  const workspaceKey = JSON.stringify(
    resolvedConfig.git.kind === 'create-branch'
      ? { ...resolvedConfig, git: { ...resolvedConfig.git, branchName: undefined } }
      : resolvedConfig
  );

  // An edit is saved once, on the first render where the form is saveable; nothing
  // else ever saves. Loading the agents, the provider settings and the project's
  // git information changes what the form shows, but those changes are only
  // written along with the next edit. What an edit sets off is saved with it
  // because canSave stays false until the form has settled: the provider's forced
  // chat UI, its settings, the agents installed on the project's host, and the
  // selected project's branch, remotes, workspaces and git context are all part
  // of canSave.
  const [edits, setEdits] = useState(0);
  const formKey = JSON.stringify([selectionKey, workspaceKey]);
  const autoSave = useRef({ edits, formKey, savedKey: formKey, pending: false });
  useEffect(() => {
    const state = autoSave.current;
    // A setter and its count land in the same render, so the key moved by the
    // edit is told apart from one moved by loading in an earlier render. An edit
    // back to what was last saved or loaded undoes the pending one.
    if (state.edits !== edits) {
      if (formKey === state.savedKey) state.pending = false;
      else if (formKey !== state.formKey) state.pending = true;
    }
    state.edits = edits;
    state.formKey = formKey;
    if (!state.pending) {
      state.savedKey = formKey;
      return;
    }
    if (!editable || !canSave) return;
    state.pending = false;
    if (state.savedKey === formKey) return;
    state.savedKey = formKey;
    savePatch();
    // Other fields use action-at-change-site.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [formKey, edits, editable, canSave]);

  function edit<Args extends unknown[]>(set: (...args: Args) => void) {
    return (...args: Args) => {
      setEdits((count) => count + 1);
      set(...args);
    };
  }
  const { initialConversation } = formState;
  const { branchSelection } = workspaceConfig;
  const editedFormState: AutomationFormState = {
    ...formState,
    setProjectId: edit(formState.setProjectId),
    initialConversation: {
      ...initialConversation,
      setProvider: edit(initialConversation.setProvider),
      setModel: edit(initialConversation.setModel),
      setAutoApprove: edit(initialConversation.setAutoApprove),
      setUseChatUi: edit(initialConversation.setUseChatUi),
      setOption: edit(initialConversation.setOption),
    },
    workspaceConfig: {
      ...workspaceConfig,
      setMode: edit(workspaceConfig.setMode),
      setPresetId: edit(workspaceConfig.setPresetId),
      setSelectedWorkspaceId: edit(workspaceConfig.setSelectedWorkspaceId),
      branchSelection: {
        ...branchSelection,
        setSelectedBranch: edit(branchSelection.setSelectedBranch),
        setPushBranch: edit(branchSelection.setPushBranch),
        setCreateBranchAndWorktree: edit(branchSelection.setCreateBranchAndWorktree),
      },
    },
  };

  function handlePromptBlur() {
    if (editable && canSave && prompt.trim() !== savedPrompt.current) savePatch();
  }

  function handleNameBlur() {
    if (!editable) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === automation.name) return;
    send({ name: trimmed }, false);
  }

  const saveError = update.error
    ? formatAutomationError(update.error)
    : availability.data?.available === false
      ? availability.data.reason
      : // Edits other than the schedule autosave only while the form can be
        // saved; say why they stopped.
        (saveBlockedReason ?? (prompt.trim() ? null : 'Add a prompt to save the automation.'));

  return {
    formState: editedFormState,
    setCronExpr,
    handlePromptBlur,
    handleNameBlur,
    isSaving: update.isPending,
    saveError,
  };
}

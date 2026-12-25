import type { AgentProviderId } from '@emdash/plugins/agents/types';
import { useEffect, useMemo, useState } from 'react';
import { hostRefFromConnectionId } from '@core/features/agents/api/browser/client';
import { useAgents } from '@core/features/agents/api/browser/use-agents';
import {
  DEFAULT_CRON_STATE,
  neverRunsReason,
  toCron,
} from '@core/features/automations/browser/CronPicker/cron-utils';
import {
  asAvailableProject,
  firstAvailableProjectId,
  getProjectSshConnectionId,
  getProjectStore,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { useProjectGitContext } from '@core/features/tasks/api/browser/create-task-modal/use-project-git-context';
import { useTaskName } from '@core/features/tasks/api/browser/create-task-modal/use-task-name';
import {
  MISSING_BRANCH_REASON,
  MISSING_PUSH_REMOTE_REASON,
  useWorkspaceConfig,
  type WorkspaceConfigInitial,
} from '@core/features/tasks/api/browser/create-task-modal/use-workspace-config';
import { useInitialConversationState } from '@core/features/tasks/contributions/browser/task-config/initial-conversation-section';
import { agentSupportsAcp, agentSupportsInitialPromptDelivery } from '@core/primitives/agents/api';
import type { Automation, ConversationConfig } from '@core/primitives/automations/api';
import type { StoredAutomationTaskConfig, TriggerConfig } from '@core/primitives/automations/api';
import { assertValidCronTrigger, getLocalTimeZone } from '@core/primitives/automations/api';
import type { BuiltinAutomationTemplate } from './automation-template';

const DEFAULT_CRON = toCron(DEFAULT_CRON_STATE);

/**
 * Derives the initial workspace config state for seeding the form from a stored automation.
 */
function workspaceInitialFromConfig(
  config: StoredAutomationTaskConfig | null | undefined
): WorkspaceConfigInitial {
  if (!config) return { mode: 'new-worktree', presetId: 'new-worktree' };
  const { git, workspace } = config.workspaceConfig;

  if (git.kind === 'create-branch') {
    return {
      mode: 'new-worktree',
      presetId: 'new-worktree',
      branchSelection: {
        createBranchAndWorktree: true,
        branchOverride: git.fromBranch,
        pushBranch: git.pushBranch,
      },
    };
  }

  if (git.kind === 'use-branch') {
    return {
      mode: 'new-worktree',
      presetId: 'new-worktree',
      branchSelection: {
        createBranchAndWorktree: false,
        branchOverride: { type: 'local', branch: git.branchName },
      },
    };
  }

  if (git.kind === 'none') {
    if (workspace.kind === 'repository-instance') {
      return {
        mode: 'existing',
        presetId: 'use-existing',
        selectedWorkspaceId: workspace.workspaceId,
      };
    }
    // repo-root or unknown
    return { mode: 'existing', presetId: 'repo-root' };
  }

  return { mode: 'new-worktree', presetId: 'new-worktree' };
}

export type AutomationFormState = ReturnType<typeof useAutomationFormState>;

export function useAutomationFormState(
  seed?: Automation,
  initialTemplate?: BuiltinAutomationTemplate
) {
  const seedTrigger = seed?.triggerConfig;
  const seedConversationConfig = seed?.conversationConfig;
  const seedConfig = seed?.taskConfig;
  const seedPrompt =
    seedConversationConfig?.prompt ?? initialTemplate?.defaultConversationConfig.initialPrompt;

  const [name, setName] = useState(seed?.name ?? initialTemplate?.name ?? '');
  const [projectId, setProjectId] = useState<string | undefined>(
    seed?.projectId ?? firstAvailableProjectId()
  );
  const [cronExpr, setCronExpr] = useState<string>(
    seedTrigger?.expr ?? initialTemplate?.defaultTrigger.expr ?? DEFAULT_CRON
  );
  const [cronTz] = useState<string>(seedTrigger?.tz ?? getLocalTimeZone());

  // A stored automation keeps its project while that project is loading or cannot load:
  // falling back to another one would move the automation there with the next save, and
  // reset the settings that belong to a project.
  const effectiveProjectId =
    projectId && (seed?.projectId || asAvailableProject(getProjectStore(projectId)))
      ? projectId
      : firstAvailableProjectId();
  const projectAvailable =
    !!effectiveProjectId && !!asAvailableProject(getProjectStore(effectiveProjectId));

  const connectionId = effectiveProjectId
    ? getProjectSshConnectionId(effectiveProjectId)
    : undefined;
  const { data: agents, isError: agentsFailed } = useAgents(hostRefFromConnectionId(connectionId));

  // The stored agent is the choice from the first render on, so the agents loading later
  // does not replace it with the default agent and clear its model and options.
  const seedProvider = seedConversationConfig?.provider as AgentProviderId | undefined;

  const seedModel = seedConversationConfig?.model ?? undefined;

  const initialConversation = useInitialConversationState(effectiveProjectId, seedProvider, {
    resetPromptOnProjectChange: false,
    initialOptions: seedConversationConfig ? (seedConversationConfig.options ?? {}) : undefined,
    launchSettings: {
      autoApprove: seedConversationConfig?.autoApprove ?? false,
      useChatUi: seedConversationConfig?.type === 'acp',
    },
  });

  const [promptSeeded, setPromptSeeded] = useState(false);
  if (!promptSeeded && seedPrompt) {
    setPromptSeeded(true);
    initialConversation.setPrompt(seedPrompt);
  }

  const [modelSeeded, setModelSeeded] = useState(false);
  if (!modelSeeded && seedModel) {
    setModelSeeded(true);
    initialConversation.setModel(seedModel);
  }

  const {
    defaultBranch,
    isUnborn,
    hasRepository,
    currentBranch,
    repositoryWorkspaceId,
    loading: gitContextLoading,
  } = useProjectGitContext(effectiveProjectId);

  // Seed the workspace settings once, from the automation as it was opened (edit
  // mode). The form owns them from then on: its own saves refresh the automation,
  // and re-seeding from that would change defaults such as the branch mode
  // without an edit, leaving the form different from what was saved.
  const [wsInitial] = useState(() => workspaceInitialFromConfig(seedConfig));

  const taskName = useTaskName({
    generatedName: seedConfig?.taskConfig.name,
    resetKey: effectiveProjectId,
  });

  const workspaceConfig = useWorkspaceConfig({
    projectId: effectiveProjectId,
    defaultBranch,
    isUnborn,
    hasRepository,
    currentBranch,
    repositoryWorkspaceId,
    pr: null, // automations don't link PRs
    taskName: taskName.effectiveTaskName || name,
    linkedIssue: null,
    branchNameUnused: true,
    // A worktree for the branch the automation already checks out (one of its own
    // runs made it, say) must not stop the automation's other settings from saving.
    storedCheckoutBranch:
      seed?.projectId === effectiveProjectId &&
      seedConfig?.workspaceConfig.git.kind === 'use-branch'
        ? seedConfig.workspaceConfig.git.branchName
        : undefined,
    resetKey: effectiveProjectId,
    initial: wsInitial,
  });

  const prompt = initialConversation.prompt;
  const provider = initialConversation.provider;
  const model = initialConversation.model;
  const useChatUi = initialConversation.useChatUi;
  const setUseChatUi = initialConversation.setUseChatUi;
  const selectedAgent = provider ? agents?.find((agent) => agent.id === provider) : null;
  const selectedCapabilities = selectedAgent?.capabilities;
  const providerSupportsAutomationPrompt =
    !provider ||
    !agents ||
    !selectedCapabilities ||
    agentSupportsInitialPromptDelivery(selectedCapabilities) ||
    agentSupportsAcp(selectedCapabilities);
  const shouldForceChatUi =
    Boolean(selectedCapabilities) &&
    !agentSupportsInitialPromptDelivery(selectedCapabilities) &&
    agentSupportsAcp(selectedCapabilities);

  useEffect(() => {
    if (shouldForceChatUi && !useChatUi) {
      setUseChatUi(true);
    }
  }, [setUseChatUi, shouldForceChatUi, useChatUi]);

  const triggerConfig: TriggerConfig = { expr: cronExpr.trim(), tz: cronTz };
  // Every save of the whole form carries the schedule, and the runtime refuses a
  // schedule that never runs (an automation stored with one, say), so it holds the
  // form like any other blocker, and says why. Finding the next run takes about
  // 0.5 ms, and 3 ms for a schedule that never runs, so it is done once per
  // schedule, not on every keystroke in the prompt or the name.
  const { expr: triggerExpr, tz: triggerTz } = triggerConfig;
  const scheduleError = useMemo(() => {
    try {
      assertValidCronTrigger({ expr: triggerExpr, tz: triggerTz });
      return undefined;
    } catch {
      return neverRunsReason(triggerExpr);
    }
  }, [triggerExpr, triggerTz]);

  const canSave =
    !scheduleError &&
    projectAvailable &&
    // The agent's capabilities decide what is saved, such as the chat UI and its options.
    !!selectedAgent &&
    initialConversation.settingsReady &&
    !initialConversation.providerLoading &&
    name.trim().length > 0 &&
    prompt.trim().length > 0 &&
    !!provider &&
    providerSupportsAutomationPrompt &&
    // Until the effect above switches to the chat UI, the form holds a terminal
    // conversation the provider cannot deliver the prompt to.
    (!shouldForceChatUi || useChatUi) &&
    // Whether the project is a repository, and the branch checked out in it, decide
    // the workspace the form resolves to.
    !gitContextLoading &&
    !!effectiveProjectId &&
    workspaceConfig.isValid;
  // What Workspace Settings decides is out of sight from the prompt, so every
  // workspace blocker that outlasts loading is explained.
  const { branchConflict } = workspaceConfig;
  const conflictHolder = branchConflict?.taskName
    ? `task ${branchConflict.taskName}`
    : 'an existing workspace';
  const workspaceBlockedReason = workspaceConfig.missingBranch
    ? MISSING_BRANCH_REASON
    : workspaceConfig.missingPushRemote
      ? workspaceConfig.stalePushRemote
        ? `Pinned push remote "${workspaceConfig.stalePushRemote}" no longer exists.`
        : MISSING_PUSH_REMOTE_REASON
      : workspaceConfig.isValid || gitContextLoading || workspaceConfig.workspaceOptionsLoading
        ? undefined
        : branchConflict
          ? `${branchConflict.branchName} is already checked out in ${conflictHolder}. ` +
            'Pick another branch or reuse that workspace in Workspace Settings.'
          : workspaceConfig.mode === 'existing'
            ? 'Select a workspace in Workspace Settings.'
            : undefined;
  const seedBlockedReason = !seed
    ? undefined
    : !projectAvailable
      ? "Changes are not saved while this automation's project is not loaded."
      : !agents
        ? agentsFailed
          ? "Changes are not saved because the host's agents could not be loaded."
          : "Changes are saved once the host's agents have loaded."
        : provider && !selectedAgent
          ? "This automation's agent is no longer available. Select another agent."
          : undefined;
  const saveBlockedReason = scheduleError ?? seedBlockedReason ?? workspaceBlockedReason;

  function buildTaskConfig(): StoredAutomationTaskConfig | null {
    const result: StoredAutomationTaskConfig = {
      version: '1',
      taskConfig: {
        version: '1',
        name: taskName.effectiveTaskName?.trim() || name.trim(),
        linkedIssue: seedConfig?.taskConfig.linkedIssue,
        initialStatus: seedConfig?.taskConfig.initialStatus,
      },
      // The workspace the form shows, the worktree picked under "Reuse an existing
      // workspace" included: runs resolve it by id and work in its directory.
      workspaceConfig: workspaceConfig.resolvedConfig,
    };

    // Strip MobX Proxy wrappers (e.g. fromBranch coming from getGitRepositoryStore)
    // before the value crosses the Electron contextBridge. The structured clone
    // algorithm rejects Proxy objects with a DataCloneError.
    return JSON.parse(JSON.stringify(result)) as StoredAutomationTaskConfig;
  }

  function buildConversationConfig(): ConversationConfig | null {
    if (!provider || !initialConversation.settingsReady) return null;
    return {
      prompt: prompt.trim(),
      provider,
      autoApprove: initialConversation.autoApprove,
      type: initialConversation.useChatUi ? 'acp' : 'pty',
      ...(initialConversation.useChatUi
        ? { options: initialConversation.options }
        : model
          ? { model }
          : {}),
      ...(seedConversationConfig?.title && { title: seedConversationConfig.title }),
    };
  }

  function applyTemplate(template: BuiltinAutomationTemplate) {
    setName(template.name);
    setCronExpr(template.defaultTrigger.expr);
    initialConversation.setPrompt(template.defaultConversationConfig.initialPrompt);
  }

  return {
    name,
    setName,
    projectId,
    setProjectId,
    effectiveProjectId,
    cronExpr,
    setCronExpr,
    cronTz,
    initialConversation,
    workspaceConfig,
    isUnborn,
    hasRepository,
    currentBranch,
    prompt,
    provider,
    model,
    canSave,
    saveBlockedReason,
    triggerConfig,
    applyTemplate,
    buildTaskConfig,
    buildConversationConfig,
  };
}

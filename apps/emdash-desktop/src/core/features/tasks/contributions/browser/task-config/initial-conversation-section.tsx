import { formatHostRef } from '@emdash/core/primitives/host/api';
import type { AgentProviderId } from '@emdash/plugins/agents/types';
import { ChatComposer } from '@emdash/ui/react/components';
import type { CommandItem, MentionItem, PromptEditorRef } from '@emdash/ui/react/components';
import { Field, Switch } from '@emdash/ui/react/primitives';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { hostRefFromConnectionId } from '@core/features/agents/api/browser/client';
import type { AgentDisableReason } from '@core/features/agents/api/browser/components/agent-selector/agent-selector-options';
import { useAgents } from '@core/features/agents/api/browser/use-agents';
import { AgentSelector } from '@core/features/agents/contributions/browser/agent-selector';
import {
  patchProviderSettings,
  readProviderSettings,
} from '@core/features/conversations/api/browser/provider-preferences';
import {
  useConversationLaunchSettings,
  type ConversationLaunchSettings,
} from '@core/features/conversations/api/browser/use-conversation-launch-settings';
import { useEffectiveProvider } from '@core/features/conversations/api/browser/use-effective-provider';
import {
  defaultConversationModel,
  initialProviderOptions,
  type ProviderSettingsSnapshot,
} from '@core/features/conversations/api/provider-settings';
import { ConversationTransportToggle } from '@core/features/conversations/contributions/browser/conversation-transport-toggle';
import {
  providerComposerOptions,
  selectCachedProviderOptions,
} from '@core/features/conversations/contributions/browser/provider-composer-options';
import { IntegrationIcon } from '@core/features/integrations/contributions/browser/integration-icon';
import { usePromptLibrary } from '@core/features/library/api/browser/prompts/use-prompt-library';
import { getProjectSshConnectionId } from '@core/features/projects/api/browser/stores/project-selectors';
import { buildIssueContextText } from '@core/features/tasks/browser/context-bar/context-actions';
import { appendInitialConversationText } from '@core/features/tasks/browser/create-task-modal/initial-conversation-text';
import { usePromptFileDrop } from '@core/features/tasks/browser/create-task-modal/use-prompt-file-drop';
import {
  agentSupportsAcp,
  agentSupportsInitialPromptDelivery,
  agentSupportsAutoApprove,
} from '@core/primitives/agents/api';
import {
  extractIssueMentionTargets,
  issueMentionToken,
  parseIssueMentionToken,
} from '@core/primitives/issues/api';
import type { LinkedIssue } from '@core/primitives/linked-issues/api';
import { cn } from '@core/primitives/styling/browser/cn';

type RenderMentionIcon = NonNullable<Parameters<typeof ChatComposer>[0]['renderMentionIcon']>;

export type InitialConversationState = {
  provider: AgentProviderId | null;
  setProvider: (provider: AgentProviderId | null) => void;
  /** The provider may still change once the host's installed agents are known. */
  providerLoading: boolean;
  projectId?: string;
  prompt: string;
  setPrompt: Dispatch<SetStateAction<string>>;
  issueContext: string | null;
  setIssueContext: (ctx: string | null) => void;
  autoApprove: boolean;
  setAutoApprove: (autoApprove: boolean) => void;
  issueContextEditorOpen: boolean;
  setIssueContextEditorOpen: (open: boolean) => void;
  /** Selected model id, or null to use the agent CLI default. */
  settingsReady: boolean;
  settings: ProviderSettingsSnapshot;
  options: Record<string, string | boolean>;
  setOption: (id: string, value: string | boolean) => void;
  flushSettings: () => Promise<void>;
  model: string | null;
  setModel: (model: string | null) => void;
  connectionId?: string;
  /** Whether to start this conversation as an ACP chat UI conversation. */
  useChatUi: boolean;
  setUseChatUi: (v: boolean) => void;
  /** Whether the currently selected provider/mode can receive an automated initial prompt. */
  initialPromptSupported: boolean;
  issueMentionContexts: Record<string, string>;
  setIssueMentionContext: (token: string, context: string | null) => void;
};

interface InitialConversationStateOptions {
  resetPromptOnProjectChange?: boolean;
  launchSettings?: ConversationLaunchSettings;
  initialOptions?: Record<string, string | boolean>;
}

export function useInitialConversationState(
  projectId?: string,
  initialProvider?: AgentProviderId,
  options: InitialConversationStateOptions = {}
): InitialConversationState {
  const { resetPromptOnProjectChange = true } = options;
  const connectionId = projectId ? getProjectSshConnectionId(projectId) : undefined;
  const { providerId, setProviderOverride, availabilityLoading } = useEffectiveProvider(
    connectionId,
    initialProvider
  );
  const { data: agents } = useAgents(hostRefFromConnectionId(connectionId));
  const [prompt, setPrompt] = useState('');
  const [issueContext, setIssueContext] = useState<string | null>(null);
  const capabilities = agents?.find((agent) => agent.id === providerId)?.capabilities;
  const launchSettings = useConversationLaunchSettings(
    formatHostRef(hostRefFromConnectionId(connectionId)),
    providerId,
    capabilities,
    options.launchSettings
  );
  const [issueContextEditorOpen, setIssueContextEditorOpen] = useState(false);
  const defaultModel = defaultConversationModel(providerId);
  const [model, setModel] = useState<string | null>(defaultModel);
  const [draftOptions, setDraftOptions] = useState(options.initialOptions);
  const savedOptions = useMemo(
    () => initialProviderOptions(providerId, launchSettings.settings.acp.options),
    [providerId, launchSettings.settings.acp.options]
  );
  const [issueMentionContexts, setIssueMentionContexts] = useState<Record<string, string>>({});

  const [prevProjectId, setPrevProjectId] = useState(projectId);
  const [prevProviderId, setPrevProviderId] = useState(providerId);
  const projectChanged = projectId !== prevProjectId;
  const providerChanged = providerId !== prevProviderId;

  if (projectChanged) {
    setPrevProjectId(projectId);
    setProviderOverride(null);
    if (resetPromptOnProjectChange) {
      setPrompt('');
    }
    setIssueContext(null);
    setIssueContextEditorOpen(false);
    setModel(defaultModel);
    setDraftOptions(undefined);
    setIssueMentionContexts({});
  } else if (providerChanged) {
    setPrevProviderId(providerId);
    setModel(defaultModel);
    setDraftOptions(undefined);
  }

  const { useChatUi, autoApprove } = launchSettings;
  const providerOptions = draftOptions ?? savedOptions;
  if (options.initialOptions !== undefined && draftOptions === undefined && launchSettings.ready) {
    setDraftOptions({ ...providerOptions });
  }
  const initialPromptSupported = useChatUi || agentSupportsInitialPromptDelivery(capabilities);

  return {
    provider: providerId,
    setProvider: setProviderOverride,
    providerLoading: availabilityLoading,
    projectId,
    prompt,
    setPrompt,
    issueContext,
    setIssueContext,
    autoApprove,
    setAutoApprove: launchSettings.setAutoApprove,
    issueContextEditorOpen,
    setIssueContextEditorOpen,
    settingsReady: launchSettings.ready,
    settings: launchSettings.settings,
    options: providerOptions,
    setOption: (id, value) => {
      if (options.initialOptions !== undefined)
        setDraftOptions((previous) => ({ ...(previous ?? providerOptions), [id]: value }));
      if (providerId)
        void patchProviderSettings(
          { host: formatHostRef(hostRefFromConnectionId(connectionId)), providerId },
          { transport: 'acp', options: { [id]: value } }
        );
    },
    flushSettings: async () => {
      if (providerId)
        await readProviderSettings({
          host: formatHostRef(hostRefFromConnectionId(connectionId)),
          providerId,
        });
    },
    model,
    setModel,
    connectionId,
    useChatUi,
    setUseChatUi: launchSettings.setUseChatUi,
    initialPromptSupported,
    issueMentionContexts,
    setIssueMentionContext: (token, context) =>
      setIssueMentionContexts((current) => {
        if (context === null) {
          const next = { ...current };
          delete next[token];
          return next;
        }
        return { ...current, [token]: context };
      }),
  };
}

function useModelOptions(
  providerId: AgentProviderId | null,
  connectionId: string | undefined
): Record<string, { name: string }> | null {
  const { data: agents } = useAgents(hostRefFromConnectionId(connectionId));
  if (!providerId) return null;
  const models = agents?.find((a) => a.id === providerId)?.capabilities.models;
  return models?.kind === 'selectable' ? models.modelOptions : null;
}

const SLASH_PROMPTS_SECTION = 'Prompts';

function promptPreview(text: string): string {
  return text.split(/\r?\n/, 1)[0] ?? '';
}

function toLinkedIssueMentionItem(issue: LinkedIssue): MentionItem {
  const token = issueMentionToken(issue.provider, issue.identifier, issue);
  return {
    id: token,
    label: token,
    name: issue.displayIdentifier ?? issue.identifier,
    kind: 'issue',
    description: issue.title,
    icon: <IntegrationIcon provider={issue.provider} size={13} />,
  };
}

function promptHasIssueMention(text: string, token: string): boolean {
  return extractIssueMentionTargets(text).some((target) => target.token === token);
}

interface InitialConversationFieldProps {
  state: InitialConversationState;
  linkedIssue?: LinkedIssue;
  includeIssueContextByDefault: boolean;
  onPromptBlur?: () => void;
  placeholder?: string;
  textareaClassName?: string;
  showAutoApproveToggle?: boolean;
  requirePromptDelivery?: boolean;
}

export function InitialConversationField({
  state,
  linkedIssue,
  includeIssueContextByDefault,
  onPromptBlur,
  placeholder,
  textareaClassName,
  showAutoApproveToggle = true,
  requirePromptDelivery = false,
}: InitialConversationFieldProps) {
  const autoApproveSwitchId = useId();
  const editorApiRef = useRef<PromptEditorRef | null>(null);
  const syncingEditorTextRef = useRef(false);
  const { value: promptLibrary } = usePromptLibrary();
  const modelOptions = useModelOptions(state.provider, state.connectionId);
  const defaultIssueContext = useMemo(
    () => (linkedIssue ? buildIssueContextText(linkedIssue) : null),
    [linkedIssue]
  );
  const issueSource = linkedIssue
    ? issueMentionToken(linkedIssue.provider, linkedIssue.identifier, linkedIssue)
    : null;
  const previousIssueContext = useRef<{
    source: string | null;
    context: string | null;
    includeByDefault: boolean;
  } | null>(null);
  const { issueContext, setIssueContext } = state;

  // Detail loading may enrich the same selection; retain edits and an explicitly removed mention.
  useEffect(() => {
    const previous = previousIssueContext.current;
    const context = includeIssueContextByDefault ? defaultIssueContext : null;
    if (
      previous?.source !== issueSource ||
      previous.includeByDefault !== includeIssueContextByDefault ||
      issueContext === previous.context
    ) {
      if (issueContext !== context) setIssueContext(context);
    }
    previousIssueContext.current = {
      source: issueSource,
      context,
      includeByDefault: includeIssueContextByDefault,
    };
  }, [
    defaultIssueContext,
    issueSource,
    includeIssueContextByDefault,
    issueContext,
    setIssueContext,
  ]);

  const { data: agents } = useAgents(hostRefFromConnectionId(state.connectionId));
  const selectedAgent = state.provider
    ? agents?.find((agent) => agent.id === state.provider)
    : null;
  const capabilities = selectedAgent?.capabilities ?? null;
  const canToggleAutoApprove = agentSupportsAutoApprove(
    capabilities,
    state.useChatUi ? 'acp' : 'pty'
  );
  const canToggleChatUi = agentSupportsAcp(capabilities);
  const canDeliverInitialPrompt = state.initialPromptSupported;
  const getDisabledReason = useCallback<AgentDisableReason>(
    (agent) =>
      requirePromptDelivery &&
      !agentSupportsInitialPromptDelivery(agent.capabilities) &&
      !agentSupportsAcp(agent.capabilities)
        ? "Doesn't support automation prompts"
        : null,
    [requirePromptDelivery]
  );
  const initialPromptInfo = !canDeliverInitialPrompt
    ? canToggleChatUi
      ? `${selectedAgent?.name ?? 'This agent'} doesn't support initial prompts in terminal mode. Enable Chat UI to send an initial prompt.`
      : `${selectedAgent?.name ?? 'This agent'} doesn't support initial prompts.`
    : null;

  const { isDragOver, dropHandlers } = usePromptFileDrop({
    // Local paths would not exist on the remote host of an SSH project.
    disableLocalFiles: Boolean(state.connectionId),
    workspaceId: state.projectId,
    onDropText: (text) =>
      state.setPrompt((current) => appendInitialConversationText(current, text)),
  });

  useEffect(() => {
    const editor = editorApiRef.current;
    if (!editor || editor.getText() === state.prompt) return;
    syncingEditorTextRef.current = true;
    try {
      editor.setText(state.prompt);
    } finally {
      syncingEditorTextRef.current = false;
    }
  }, [state.prompt]);

  const linkedIssueMention = useMemo(
    () => (linkedIssue ? toLinkedIssueMentionItem(linkedIssue) : null),
    [linkedIssue]
  );
  const previousIssueMention = useRef<MentionItem | null>(null);

  useEffect(() => {
    const editor = editorApiRef.current;
    if (!editor) return;
    const previous = previousIssueMention.current;
    previousIssueMention.current = linkedIssueMention;
    syncingEditorTextRef.current = true;
    try {
      if (previous && previous.id !== linkedIssueMention?.id) editor.removeMention(previous.id);
      if (!linkedIssueMention) return;
      if (!state.issueContext) {
        editor.removeMention(linkedIssueMention.id);
        return;
      }
      if (!promptHasIssueMention(editor.getText(), linkedIssueMention.id)) {
        editor.prependMention(linkedIssueMention);
      }
    } finally {
      syncingEditorTextRef.current = false;
    }
  }, [linkedIssueMention, state.issueContext, state.prompt]);

  const renderMentionIcon = useCallback<RenderMentionIcon>(({ id, kind }) => {
    if (kind !== 'issue') return null;
    const target = parseIssueMentionToken(id);
    if (!target) return null;
    return <IntegrationIcon provider={target.provider} size={12} />;
  }, []);

  const querySlashItems = useCallback(
    async (query: string): Promise<CommandItem[]> => {
      const normalized = query.trim().toLowerCase();
      return promptLibrary
        .filter((prompt) => {
          if (!normalized) return true;
          return [prompt.title, prompt.prompt].some((value) =>
            value.toLowerCase().includes(normalized)
          );
        })
        .map((prompt) => ({
          id: `prompt:${prompt.id}`,
          name: prompt.title,
          label: prompt.title,
          description: promptPreview(prompt.prompt),
          behavior: 'insert-text' as const,
          insertText: prompt.prompt,
          section: SLASH_PROMPTS_SECTION,
        }));
    },
    [promptLibrary]
  );

  const handleComposerInputChange = useCallback(
    (text: string) => {
      if (!canDeliverInitialPrompt) return;
      state.setPrompt(text);
      if (syncingEditorTextRef.current || !linkedIssueMention || !state.issueContext) return;

      if (!promptHasIssueMention(text, linkedIssueMention.id)) {
        state.setIssueContext(null);
      }
    },
    [canDeliverInitialPrompt, linkedIssueMention, state]
  );

  return (
    <Field.Root>
      <div
        className={cn(
          'flex flex-col gap-2 transition-colors',
          isDragOver && 'bg-accent/10 ring-2 ring-accent/50 ring-inset'
        )}
        onBlur={onPromptBlur}
        {...(canDeliverInitialPrompt ? dropHandlers : {})}
      >
        <AgentSelector
          value={state.provider}
          onChange={(provider) => state.setProvider(provider)}
          connectionId={state.connectionId}
          getDisabledReason={getDisabledReason}
          contentClassName="w-64"
          trailingControl={
            canToggleChatUi ? (
              <ConversationTransportToggle
                value={state.useChatUi ? 'acp' : 'pty'}
                disabled={!state.settingsReady}
                onValueChange={(value) => state.setUseChatUi(value === 'acp')}
              />
            ) : null
          }
        />

        {showAutoApproveToggle && canToggleAutoApprove ? (
          <div className="flex items-center gap-2">
            <Switch
              id={autoApproveSwitchId}
              checked={state.autoApprove}
              onCheckedChange={state.setAutoApprove}
              disabled={!state.provider}
            />
            <Field.Label htmlFor={autoApproveSwitchId}>Auto-approve permissions</Field.Label>
          </div>
        ) : null}

        <ChatComposer
          canSubmit={false}
          showSubmitButton={false}
          placeholder={
            placeholder ?? 'Describe what the agent should do, or use / to select a prompt...'
          }
          onSubmit={() => {}}
          onInputChange={handleComposerInputChange}
          disabled={!canDeliverInitialPrompt}
          editorApiRef={editorApiRef}
          renderMentionIcon={renderMentionIcon}
          queryCommands={canDeliverInitialPrompt ? querySlashItems : undefined}
          {...(state.useChatUi
            ? providerComposerOptions(
                selectCachedProviderOptions(state.settings.catalogs, state.options),
                state.options,
                state.setOption
              )
            : {
                modelOptions,
                selectedModel: state.model ?? undefined,
                onModelChange: (modelId: string) => state.setModel(modelId || null),
              })}
          className={textareaClassName}
        />
        {initialPromptInfo ? <Field.Description>{initialPromptInfo}</Field.Description> : null}
      </div>
    </Field.Root>
  );
}

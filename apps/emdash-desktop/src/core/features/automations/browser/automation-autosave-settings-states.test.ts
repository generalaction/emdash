import { formatHostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { PromptEditorRef } from '@emdash/ui/react/components';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useAutomationFormState,
  type AutomationFormState,
} from '@core/features/automations/browser/useAutomationFormState';
import { useAutomationSettingsAutoSave } from '@core/features/automations/browser/useAutomationSettingsAutoSave';
import type * as EffectiveProviderModule from '@core/features/conversations/api/browser/use-effective-provider';
import { emptyProviderSettings } from '@core/features/conversations/api/provider-settings';
import type {
  ProviderPreferencePatch,
  ProviderSettingsSnapshot,
} from '@core/features/conversations/api/provider-settings';
import type * as AutomationsApi from '@core/primitives/automations/api';
import type {
  Automation,
  ConversationConfig,
  StoredAutomationTaskConfig,
} from '@core/primitives/automations/api';

// The automation form with the real useWorkspaceConfig and useBranchName: only the
// project settings store and the surrounding services are faked, so the project
// branch prefix state reaches the auto-save the way it does in the app.

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  getProjectSshConnectionId: vi.fn(),
  setProviderOverride: vi.fn(),
  editorText: '',
  editorApi: {
    focus: vi.fn(),
    clear: vi.fn(),
    getText: vi.fn(() => mocks.editorText),
    setText: vi.fn((text: string) => {
      mocks.editorText = text;
    }),
    insertMention: vi.fn(),
    prependMention: vi.fn(),
    removeMention: vi.fn(),
    setMentionPending: vi.fn(),
  },
  lastChatComposerProps: null as unknown,
  updateAutomation: vi.fn(async () => {}),
  missingBranch: false,
  branchConflict: false,
  autoApproveKind: 'supported',
  providerId: 'claude',
  acpKind: 'supported',
  preferredConversationType: 'pty' as 'acp' | 'pty',
  // What the automation's project and host have loaded so far.
  agentsLoaded: true,
  agentsFailed: false,
  pushOnCreate: false,
  hasRepository: true,
  remotesKnown: true,
  hasRemote: true,
  // Another project, picked in the form. While its path inspection and HEAD read
  // are loading it reads as a repository with no current branch; a folder that
  // is not a repository has no default branch.
  otherProject: {
    hasRepository: true,
    defaultBranch: { type: 'local', branch: 'main' } as
      | { type: 'local'; branch: string }
      | undefined,
    currentBranch: 'main' as string | null,
    loading: false,
    isUnborn: false,
  },
  // Replaces the first project's git context when set.
  firstProject: null as null | {
    hasRepository: boolean;
    defaultBranch: { type: 'local'; branch: string } | undefined;
    currentBranch: string | null;
    isUnborn: boolean;
  },
  firstAvailableProjectId: 'project-1',
  // Projects whose context is still loading or failed to load.
  unavailableProjects: new Set<string>(),
  preferencesReady: true,
  preferences: { version: '1', entries: {} } as {
    version: string;
    entries: Record<string, ProviderSettingsSnapshot>;
  },
}));

// Counts how often the form looks for the schedule's next run.
const scheduleChecks = vi.hoisted(() => ({ count: 0 }));
vi.mock('@core/primitives/automations/api', async (importOriginal) => {
  const real = await importOriginal<typeof AutomationsApi>();
  return {
    ...real,
    assertValidCronTrigger: (trigger: AutomationsApi.TriggerConfig) => {
      scheduleChecks.count += 1;
      real.assertValidCronTrigger(trigger);
    },
  };
});

vi.mock('@core/features/tasks/api/browser/create-task-modal/use-task-name', () => ({
  useTaskName: () => ({ effectiveTaskName: 'Review changes' }),
}));
vi.mock('@core/features/automations/browser/use-automations', () => ({
  useUpdateAutomation: () => ({ mutateAsync: mocks.updateAutomation }),
  useAutomationTargetAvailability: () => ({ data: { available: true } }),
}));

vi.mock('@core/features/conversations/api/browser/provider-preferences', async () => {
  const { useSyncExternalStore } = await import('react');
  const { emptyProviderSettings } =
    await import('@core/features/conversations/api/provider-settings');
  const listeners = new Set<() => void>();
  const key = (scope: { host: string; providerId: string }) =>
    JSON.stringify([scope.host, scope.providerId]);
  const read = (scope: { host: string; providerId: string }) =>
    mocks.preferences.entries[key(scope)] ?? emptyProviderSettings;
  const write = (scope: { host: string; providerId: string }, value: ProviderSettingsSnapshot) => {
    mocks.preferences = {
      version: '1',
      entries: { ...mocks.preferences.entries, [key(scope)]: value },
    };
    for (const listener of listeners) listener();
  };
  return {
    useProviderSettings: (scope: { host: string; providerId: string } | null) => {
      const settings = useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        () => (scope ? read(scope) : emptyProviderSettings)
      );
      return { settings, ready: mocks.preferencesReady };
    },
    readProviderSettings: async (scope: { host: string; providerId: string }) => read(scope),
    patchProviderSettings: async (
      scope: { host: string; providerId: string },
      patch: ProviderPreferencePatch
    ) => {
      const settings = read(scope);
      write(
        scope,
        patch.transport === 'acp'
          ? {
              ...settings,
              acp: { ...settings.acp, options: { ...settings.acp.options, ...patch.options } },
            }
          : { ...settings, pty: { ...settings.pty, autoApprove: patch.autoApprove } }
      );
    },
  };
});

vi.mock('@emdash/ui/react/components', () => ({
  ChatComposer: (props: unknown) => {
    mocks.lastChatComposerProps = props;
    const { editorApiRef } = props as { editorApiRef?: React.Ref<PromptEditorRef> };
    if (typeof editorApiRef === 'function') {
      editorApiRef(mocks.editorApi as unknown as PromptEditorRef);
    } else if (editorApiRef) {
      editorApiRef.current = mocks.editorApi as unknown as PromptEditorRef;
    }
    return null;
  },
}));

vi.mock('@core/features/integrations/contributions/browser/integration-icon', () => ({
  IntegrationIcon: () => null,
}));

vi.mock('@core/features/integrations/api/browser/use-connected-issue-providers', () => ({
  useConnectedIssueProviders: () => ({
    connectedProviders: [],
    hasAnyIssueIntegration: false,
    isProviderUsable: () => false,
    isCheckingConnections: false,
  }),
}));

vi.mock('@core/features/library/api/browser/prompts/use-prompt-library', () => ({
  usePromptLibrary: () => ({ value: [] }),
}));

vi.mock('@core/features/agents/contributions/browser/agent-selector', () => ({
  AgentSelector: () => null,
}));

vi.mock('@core/features/tasks/browser/components/issue-selector/issue-selector', () => ({
  ProviderLogo: () => null,
}));

vi.mock('@core/features/tasks/browser/create-task-modal/use-prompt-file-drop', () => ({
  usePromptFileDrop: () => ({ isDragOver: false, dropHandlers: {} }),
}));

vi.mock('@core/features/tasks/browser/context-bar/add-context-popover', () => ({
  AddContextPopover: () => null,
}));

vi.mock('@core/features/agents/api/browser/use-agents', () => ({
  useAgents: () => ({
    isError: mocks.agentsFailed,
    data: !mocks.agentsLoaded
      ? undefined
      : [
          {
            id: mocks.providerId,
            capabilities: {
              acp: { kind: mocks.acpKind },
              autoApprove: { kind: mocks.autoApproveKind },
              models: { kind: 'none' },
              ...(mocks.providerId === 'kimi' && { prompt: { kind: 'pty-only' } }),
            },
          },
          ...[
            // Takes its prompt only in the chat UI, like Kimi.
            { id: 'kimi', capabilities: { prompt: { kind: 'pty-only' } } },
            { id: 'codex', capabilities: {} },
          ]
            .filter((agent) => agent.id !== mocks.providerId)
            .map(({ id, capabilities }) => ({
              id,
              capabilities: {
                acp: { kind: 'supported' },
                autoApprove: { kind: 'supported' },
                models: { kind: 'none' },
                ...capabilities,
              },
            })),
        ],
  }),
}));

vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { warn: vi.fn() },
}));

vi.mock(
  '@core/features/conversations/api/browser/use-effective-provider',
  async (importOriginal) => {
    const real = await importOriginal<typeof EffectiveProviderModule>();
    return {
      useEffectiveProvider: (...args: Parameters<typeof real.useEffectiveProvider>) =>
        providerHost.real
          ? real.useEffectiveProvider(...args)
          : {
              providerId: mocks.agentsLoaded ? mocks.providerId : null,
              setProviderOverride: (providerId: string | null) => {
                mocks.setProviderOverride(providerId);
                if (providerId) mocks.providerId = providerId;
              },
              createDisabled: false,
            },
    };
  }
);

// The real provider choice, for one host's installed agents: the default agent
// when it is installed there, otherwise the first agent that is.
const providerHost = vi.hoisted(() => ({
  real: false,
  defaultAgent: 'claude',
  statuses: {} as Record<string, Array<{ id: string; status: string }> | undefined>,
}));
vi.mock('@core/features/agents/api/browser/use-agent-installation-statuses', () => ({
  useAgentInstallationStatuses: (host: { type: string; id: string }) => {
    const data = providerHost.statuses[host.type === 'remote' ? host.id : 'local'];
    return { data, isLoading: data === undefined };
  },
}));

// The project settings store as useBranchName reads it: durable data once loaded,
// `pageData.loading` / `pageData.error` for the request state.
const settingsStore = vi.hoisted(() => ({
  durableDomains: null as null | { gitIdentity: { stored: { branchPrefix?: string } } },
  pageData: { loading: true, error: undefined as string | undefined },
  domains: null,
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectSshConnectionId: mocks.getProjectSshConnectionId,
  getProjectSettingsStore: () => settingsStore,
  asAvailableProject: (store: { id: string } | undefined) =>
    store && !mocks.unavailableProjects.has(store.id) ? {} : undefined,
  firstAvailableProjectId: () => mocks.firstAvailableProjectId,
  projectData: () => ({ repositoryWorkspaceId: 'workspace-1' }),
  getProjectStore: (id: string) => ({ id }),
  getProjectViewStore: vi.fn(() => undefined),
}));

vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: (key: string) => ({
    value:
      key === 'project'
        ? { branchPrefix: 'app', appendRandomBranchSuffix: true, pushOnCreate: mocks.pushOnCreate }
        : key === 'defaultAgent'
          ? providerHost.defaultAgent
          : mocks.preferredConversationType,
    isLoading: false,
    isSaving: false,
    updateAsync: async () => {},
  }),
}));

vi.mock('@core/features/tasks/api/browser/create-task-modal/use-project-git-context', () => ({
  useProjectGitContext: (projectId: string) =>
    projectId === 'project-2'
      ? { ...mocks.otherProject, repositoryWorkspaceId: 'workspace-1' }
      : {
          defaultBranch: { type: 'local', branch: 'main' },
          hasRepository: mocks.hasRepository,
          isUnborn: false,
          currentBranch: 'main',
          ...mocks.firstProject,
          repositoryWorkspaceId: 'workspace-1',
          loading: false,
        },
}));

vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => {
    const origin = { name: 'origin', url: 'https://github.com/acme/repo.git' };
    const remote = mocks.remotesKnown && mocks.hasRemote ? origin : null;
    return {
      baseRemote: remote,
      pushRemote: remote,
      remotesObservation: { kind: mocks.remotesKnown ? 'fresh' : 'unavailable' },
      localBranches: [],
    };
  },
}));

vi.mock('@core/features/tasks/api/browser/create-task-modal/use-project-workspace-options', () => ({
  useProjectWorkspaceOptions: () => ({
    data: [
      { key: 'root', workspaceId: 'workspace-1', kind: 'repository', branchName: 'main' },
      { key: 'ws-2', workspaceId: 'ws-2', kind: 'worktree', branchName: 'feature' },
      // A worktree of an archived task, one a deleted task left, and one adopted from
      // outside Emdash: the picker lists them all.
      { key: 'ws-archived', workspaceId: 'ws-archived', kind: 'worktree', branchName: 'old' },
      { key: 'ws-unlinked', workspaceId: 'ws-unlinked', kind: 'worktree', branchName: 'left' },
      { key: 'ws-adopted', workspaceId: 'ws-adopted', kind: 'worktree', branchName: 'outside' },
    ],
    isLoading: false,
  }),
}));

const automation: Automation = {
  id: 'automation-1',
  name: 'Nightly',
  projectId: 'project-1',
  enabled: true,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  conversationConfig: {
    prompt: 'Run the nightly checks',
    provider: 'claude',
    autoApprove: false,
    type: 'pty',
  },
  triggerConfig: { expr: '0 3 * * *', tz: 'UTC' },
  taskConfig: {
    version: '1',
    taskConfig: { version: '1', name: 'Nightly' },
    workspaceConfig: {
      version: '2',
      git: {
        kind: 'create-branch',
        branchName: 'proj/nightly-stored',
        fromBranch: { type: 'local', branch: 'main' },
        pushBranch: false,
      },
      workspace: { kind: 'new-worktree' },
    },
  },
};

let latest: ReturnType<typeof useAutomationSettingsAutoSave> | undefined;
let opened: { automation: Automation; editable: boolean } = { automation, editable: true };
let renders = 0;
function AutomationEditProbe() {
  renders += 1;
  latest = useAutomationSettingsAutoSave(opened.automation, opened.editable);
  return null;
}

const loaded = { gitIdentity: { stored: { branchPrefix: 'proj' } } };
type SettingsState = () => void;
const loading: SettingsState = () => {
  settingsStore.durableDomains = null;
  settingsStore.pageData = { loading: true, error: settingsStore.pageData.error };
};
const failed: SettingsState = () => {
  settingsStore.durableDomains = null;
  settingsStore.pageData = { loading: false, error: 'Failed to load project settings' };
};
const succeeded: SettingsState = () => {
  settingsStore.durableDomains = loaded;
  settingsStore.pageData = { loading: false, error: undefined };
};

// Each sequence starts with the state the automation is opened in.
const requestStates: Array<[string, SettingsState[]]> = [
  ['already loaded', [succeeded]],
  ['loading, then loaded', [loading, succeeded]],
  ['hanging', [loading, loading]],
  ['failing', [loading, failed]],
  ['failing, then retried successfully', [failed, loading, succeeded]],
];

describe('automation auto-save with the real branch name hook', () => {
  let dom: JSDOM;
  let root: Root;

  beforeEach(() => {
    latest = undefined;
    mocks.preferences = { version: '1', entries: {} };
    mocks.providerId = 'claude';
    mocks.preferredConversationType = 'pty';
    mocks.preferencesReady = true;
    mocks.agentsLoaded = true;
    mocks.agentsFailed = false;
    mocks.pushOnCreate = false;
    mocks.hasRepository = true;
    mocks.remotesKnown = true;
    mocks.hasRemote = true;
    mocks.otherProject = {
      hasRepository: true,
      defaultBranch: { type: 'local', branch: 'main' },
      currentBranch: 'main',
      loading: false,
      isUnborn: false,
    };
    mocks.firstProject = null;
    mocks.firstAvailableProjectId = 'project-1';
    mocks.unavailableProjects.clear();
    opened = { automation, editable: true };
    mocks.updateAutomation.mockClear();
    providerHost.real = false;
    providerHost.statuses = {};
    mocks.getProjectSshConnectionId.mockReset();
    settingsStore.durableDomains = null;
    settingsStore.pageData = { loading: true, error: undefined };
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://localhost',
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('localStorage', dom.window.localStorage);
    root = createRoot(dom.window.document.getElementById('root') as HTMLDivElement);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    dom.window.close();
  });

  async function open(states: SettingsState[], edit?: () => void) {
    for (const [index, setState] of states.entries()) {
      setState();
      await act(async () => root.render(React.createElement(AutomationEditProbe)));
      if (index === 0 && edit) {
        // The form is never blocked by the prefix state, and its name is never blank.
        expect(latest?.formState.canSave).toBe(true);
        expect(latest?.formState.workspaceConfig.branchNameState.branchName).not.toBe('');
        await act(async () => edit());
      }
    }
    await act(async () => root.render(React.createElement(AutomationEditProbe)));
  }

  it.each(requestStates)('does not save on open when the settings are %s', async (_, states) => {
    await open(states);

    expect(mocks.updateAutomation).not.toHaveBeenCalled();
  });

  it.each(requestStates)(
    'saves an edit at once and only once when the settings are %s',
    async (_, states) => {
      await open(states, () =>
        latest?.formState.workspaceConfig.branchSelection.setPushBranch(true)
      );

      expect(mocks.updateAutomation).toHaveBeenCalledTimes(1);
      expect(mocks.updateAutomation).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'automation-1',
          patch: expect.objectContaining({
            taskConfig: expect.objectContaining({
              workspaceConfig: expect.objectContaining({
                git: expect.objectContaining({ kind: 'create-branch', pushBranch: true }),
              }),
            }),
          }),
        })
      );
    }
  );
  describe('while the agents and the project load', () => {
    const rerender = () => act(async () => root.render(React.createElement(AutomationEditProbe)));
    const workspace = () => latest!.formState.workspaceConfig;
    const savedGit = () =>
      (
        mocks.updateAutomation.mock.calls as unknown as Array<
          [{ patch: { taskConfig: StoredAutomationTaskConfig } }]
        >
      ).map(([call]) => call.patch.taskConfig.workspaceConfig.git);

    // A create-branch automation saved before the push choice was stored.
    const withoutPushChoice: Automation = {
      ...automation,
      taskConfig: {
        ...automation.taskConfig!,
        workspaceConfig: {
          version: '2',
          git: {
            kind: 'create-branch',
            branchName: 'proj/nightly-stored',
            fromBranch: { type: 'local', branch: 'main' },
          },
          workspace: { kind: 'new-worktree' },
        },
      },
    };
    const pushing: Automation = {
      ...automation,
      taskConfig: {
        ...automation.taskConfig!,
        workspaceConfig: {
          version: '2',
          git: {
            kind: 'create-branch',
            branchName: 'proj/nightly-stored',
            fromBranch: { type: 'local', branch: 'main' },
            pushBranch: true,
          },
          workspace: { kind: 'new-worktree' },
        },
      },
    };

    /** Opens the automation before anything has loaded and the view can be edited. */
    async function openLoading(stored: Automation) {
      succeeded();
      mocks.agentsLoaded = false;
      mocks.remotesKnown = false;
      opened = { automation: stored, editable: false };
      await rerender();
    }

    it('does not save the push choice the project no longer allows on open', async () => {
      // No push remote, and no push choice stored with the automation.
      mocks.pushOnCreate = true;
      mocks.hasRemote = false;
      await openLoading(withoutPushChoice);
      expect(workspace().branchSelection.pushBranch).toBe(true);

      mocks.agentsLoaded = true;
      mocks.remotesKnown = true;
      await rerender();
      opened.editable = true;
      await rerender();

      expect(workspace().branchSelection.pushBranch).toBe(false);
      expect(latest?.formState.canSave).toBe(true);
      expect(mocks.updateAutomation).not.toHaveBeenCalled();
    });

    it('does not rewrite a new-worktree automation when the project is not a repository on open', async () => {
      // The path inspection settles before the view can be edited.
      await openLoading(automation);
      mocks.agentsLoaded = true;
      mocks.remotesKnown = true;
      mocks.hasRepository = false;
      await rerender();
      opened.editable = true;
      await rerender();

      expect(workspace().resolvedConfig.git).toEqual({ kind: 'none' });
      expect(latest?.formState.canSave).toBe(true);
      expect(mocks.updateAutomation).not.toHaveBeenCalled();
    });

    it('does not save the provider the agents resolve to on open', async () => {
      await openLoading(automation);
      expect(latest?.formState.provider).toBeNull();
      mocks.remotesKnown = true;
      mocks.agentsLoaded = true;
      await rerender();
      opened.editable = true;
      await rerender();

      expect(latest?.formState.provider).toBe('claude');
      expect(mocks.updateAutomation).not.toHaveBeenCalled();
    });

    const hydration: Record<string, () => void> = {
      agents: () => (mocks.agentsLoaded = true),
      remotes: () => (mocks.remotesKnown = true),
      'not a repository': () => (mocks.hasRepository = false),
      editable: () => (opened.editable = true),
    };
    const orders = (names: string[]): string[][] =>
      names.length <= 1
        ? [names]
        : names.flatMap((name) =>
            orders(names.filter((other) => other !== name)).map((rest) => [name, ...rest])
          );

    // Stored before the schedule was checked: every year on February 30th never runs.
    const neverRuns: Automation = {
      ...withoutPushChoice,
      triggerConfig: { expr: '0 9 30 2 *', tz: 'UTC' },
    };
    it.each(
      orders(Object.keys(hydration)).flatMap((order) => [
        [order.join(', '), 'a schedule that runs', withoutPushChoice, order] as const,
        [order.join(', '), 'a schedule that never runs', neverRuns, order] as const,
      ])
    )(
      'saves nothing when opened, viewed and closed as %s settle, with %s',
      async (_, _schedule, stored, order) => {
        mocks.pushOnCreate = true;
        mocks.hasRemote = false;
        await openLoading(stored);
        for (const step of order) {
          hydration[step]!();
          await rerender();
        }
        await rerender();
        act(() => root.unmount());
        root = createRoot(document.getElementById('root') as HTMLDivElement);

        expect(mocks.updateAutomation).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['load', true],
      ['are still loading', false],
    ])(
      'saves an edit made while the agents and remotes load, once, when the remotes %s',
      async (_, remotesLoad) => {
        await openLoading(automation);
        opened.editable = true;
        await rerender();
        await act(async () =>
          workspace().branchSelection.setSelectedBranch({ type: 'local', branch: 'develop' })
        );
        mocks.agentsLoaded = true;
        await rerender();
        mocks.remotesKnown = remotesLoad;
        await rerender();
        await rerender();

        expect(savedGit()).toEqual([
          expect.objectContaining({ fromBranch: { type: 'local', branch: 'develop' } }),
        ]);
      }
    );

    it('saves an edit made while the form is invalid once it becomes valid', async () => {
      mocks.hasRemote = false;
      await openLoading(pushing);
      mocks.agentsLoaded = true;
      mocks.remotesKnown = true;
      opened.editable = true;
      await rerender();
      expect(latest?.formState.canSave).toBe(false);

      await act(async () =>
        workspace().branchSelection.setSelectedBranch({ type: 'local', branch: 'develop' })
      );
      await rerender();
      expect(mocks.updateAutomation).not.toHaveBeenCalled();

      mocks.hasRemote = true;
      await rerender();
      await rerender();

      expect(savedGit()).toEqual([
        expect.objectContaining({
          fromBranch: { type: 'local', branch: 'develop' },
          pushBranch: true,
        }),
      ]);
    });

    it('shows a value the project changed and saves it only with the next edit', async () => {
      mocks.pushOnCreate = true;
      mocks.hasRemote = false;
      await openLoading(withoutPushChoice);
      mocks.agentsLoaded = true;
      mocks.remotesKnown = true;
      opened.editable = true;
      await rerender();
      await rerender();
      expect(workspace().branchSelection.pushBranch).toBe(false);
      expect(mocks.updateAutomation).not.toHaveBeenCalled();

      await act(async () =>
        workspace().branchSelection.setSelectedBranch({ type: 'local', branch: 'develop' })
      );
      await rerender();

      expect(savedGit()).toEqual([
        expect.objectContaining({
          fromBranch: { type: 'local', branch: 'develop' },
          pushBranch: false,
        }),
      ]);
    });

    it('retries a prompt whose save failed on the next blur', async () => {
      await open([succeeded]);
      mocks.updateAutomation.mockRejectedValueOnce(new Error('Wire transport disconnected'));
      await act(async () => latest?.formState.initialConversation.setPrompt('Run the checks'));
      await act(async () => latest?.handlePromptBlur());
      expect(mocks.updateAutomation).toHaveBeenCalledTimes(1);

      await act(async () => latest?.handlePromptBlur());
      expect(mocks.updateAutomation).toHaveBeenCalledTimes(2);
      expect(mocks.updateAutomation).toHaveBeenLastCalledWith(
        expect.objectContaining({
          patch: expect.objectContaining({
            conversationConfig: expect.objectContaining({ prompt: 'Run the checks' }),
          }),
        })
      );

      // Once it is saved, leaving the prompt again writes nothing.
      await act(async () => latest?.handlePromptBlur());
      expect(mocks.updateAutomation).toHaveBeenCalledTimes(2);
    });

    it('retries an edit whose save failed when the prompt is left', async () => {
      await open([succeeded]);
      mocks.updateAutomation.mockRejectedValueOnce(new Error('Wire transport disconnected'));
      await act(async () => latest?.formState.initialConversation.setAutoApprove(true));
      expect(mocks.updateAutomation).toHaveBeenCalledTimes(1);

      await act(async () => latest?.handlePromptBlur());
      expect(mocks.updateAutomation).toHaveBeenCalledTimes(2);
      expect(mocks.updateAutomation).toHaveBeenLastCalledWith(
        expect.objectContaining({
          patch: expect.objectContaining({
            conversationConfig: expect.objectContaining({ autoApprove: true }),
          }),
        })
      );
    });

    it('saves the prompt on blur only when it changed', async () => {
      await open([succeeded]);
      await act(async () => latest?.handlePromptBlur());
      expect(mocks.updateAutomation).not.toHaveBeenCalled();

      await act(async () => latest?.formState.initialConversation.setPrompt('Run the checks'));
      await act(async () => latest?.handlePromptBlur());
      expect(mocks.updateAutomation).toHaveBeenCalledTimes(1);
      expect(mocks.updateAutomation).toHaveBeenCalledWith(
        expect.objectContaining({
          patch: expect.objectContaining({
            conversationConfig: expect.objectContaining({ prompt: 'Run the checks' }),
          }),
        })
      );
    });

    it('does not save an unchanged prompt again before the stored automation refreshes', async () => {
      await open([succeeded]);
      await act(async () => latest?.formState.initialConversation.setPrompt('Run the checks'));
      await act(async () => latest?.handlePromptBlur());
      await act(async () => latest?.formState.initialConversation.setAutoApprove(true));
      // Focus leaves the composer again while `automation` still holds the old prompt.
      await act(async () => latest?.handlePromptBlur());

      expect(mocks.updateAutomation).toHaveBeenCalledTimes(2);
    });

    it('saves nothing for an edit that is undone before the form can be saved', async () => {
      await openLoading(automation);
      opened.editable = true;
      await rerender();
      const select = (branch: string) =>
        act(async () => workspace().branchSelection.setSelectedBranch({ type: 'local', branch }));
      await select('develop');
      await select('main');
      mocks.agentsLoaded = true;
      mocks.remotesKnown = true;
      await rerender();
      await rerender();

      expect(mocks.updateAutomation).not.toHaveBeenCalled();
    });
  });
  describe('what an edit sets off', () => {
    const rerender = () => act(async () => root.render(React.createElement(AutomationEditProbe)));
    const form = () => latest!.formState;
    const saved = () =>
      (
        mocks.updateAutomation.mock.calls as unknown as Array<
          [
            {
              patch: {
                projectId: string;
                taskConfig: StoredAutomationTaskConfig;
                conversationConfig: ConversationConfig;
              };
            },
          ]
        >
      ).map(([call]) => call.patch);
    /** The automation stored by the last save is the one the form shows. */
    function expectStoredMatchesForm(saves: number) {
      expect(saved()).toHaveLength(saves);
      const last = saved().at(-1)!;
      expect(last.projectId).toBe(form().effectiveProjectId);
      expect(last.conversationConfig).toEqual(form().buildConversationConfig());
      expect(last.taskConfig).toEqual(form().buildTaskConfig());
      expect(last.taskConfig.workspaceConfig).toEqual(form().workspaceConfig.resolvedConfig);
    }
    const withConversation = (conversationConfig: ConversationConfig): Automation => ({
      ...automation,
      conversationConfig,
    });
    const inRepository: Automation = {
      ...automation,
      taskConfig: {
        ...automation.taskConfig!,
        workspaceConfig: {
          version: '2',
          git: { kind: 'none' },
          workspace: { kind: 'repository-instance', workspaceId: 'workspace-1' },
        },
      },
    };
    async function openWith(stored: Automation) {
      succeeded();
      opened = { automation: stored, editable: true };
      await rerender();
      await rerender();
      expect(mocks.updateAutomation).not.toHaveBeenCalled();
    }

    it('unavailable project does not retarget an edited automation', async () => {
      const reusesWorktree: Automation = {
        ...automation,
        taskConfig: {
          ...automation.taskConfig!,
          workspaceConfig: {
            version: '2',
            git: { kind: 'none' },
            workspace: { kind: 'repository-instance', workspaceId: 'ws-2' },
          },
        },
      };
      mocks.unavailableProjects.add('project-1');
      mocks.firstAvailableProjectId = 'project-2';
      await openWith(reusesWorktree);

      const editPrompt = async (prompt: string) => {
        await act(async () => form().initialConversation.setPrompt(prompt));
        await act(async () => latest!.handlePromptBlur());
      };
      await editPrompt('Edited while the project loads');
      expect(saved()).toEqual([]);
      expect(latest!.saveError).toContain('project is not loaded');

      mocks.unavailableProjects.clear();
      await rerender();
      await editPrompt('Edited once it loaded');

      expect(saved()).toHaveLength(1);
      expect(saved()[0]).toMatchObject({
        projectId: 'project-1',
        taskConfig: { workspaceConfig: reusesWorktree.taskConfig!.workspaceConfig },
      });
    });

    it.each<[string, ConversationConfig]>([
      [
        'model',
        { prompt: 'Run', provider: 'codex', autoApprove: false, type: 'pty', model: 'gpt-5' },
      ],
      [
        'chat UI options',
        {
          prompt: 'Run',
          provider: 'codex',
          autoApprove: false,
          type: 'acp',
          options: { model: 'gpt-5' },
        },
      ],
    ])(
      "keeps the stored agent and its %s when the host's agents load late",
      async (_, conversation) => {
        providerHost.real = true;
        mocks.agentsLoaded = false;
        await openWith(withConversation(conversation));

        await act(async () => form().workspaceConfig.branchSelection.setPushBranch(true));
        expect(saved()).toEqual([]);

        mocks.agentsLoaded = true;
        providerHost.statuses = {
          local: ['claude', 'codex'].map((id) => ({ id, status: 'available' })),
        };
        await rerender();
        await rerender();

        expect(saved().map((patch) => patch.conversationConfig)).toEqual([conversation]);
      }
    );

    it("says why nothing is saved when the host's agents cannot be loaded", async () => {
      mocks.agentsLoaded = false;
      await openWith(automation);
      expect(latest!.saveError).toContain("once the host's agents have loaded");

      mocks.agentsFailed = true;
      await rerender();

      expect(form().canSave).toBe(false);
      expect(latest!.saveError).toContain('agents could not be loaded');

      mocks.agentsFailed = false;
      mocks.agentsLoaded = true;
      await rerender();

      expect(form().canSave).toBe(true);
      expect(latest!.saveError).toBeNull();
    });

    it('renames an automation while its project is not loaded', async () => {
      mocks.unavailableProjects.add('project-1');
      mocks.firstAvailableProjectId = 'project-2';
      await openWith(automation);
      expect(form().canSave).toBe(false);

      await act(async () => form().setName('Renamed'));
      await act(async () => latest!.handleNameBlur());

      expect(saved()).toEqual([{ name: 'Renamed' }]);
    });

    it('says why an automation whose agent no longer exists is not saved', async () => {
      providerHost.real = true;
      providerHost.statuses = { local: [{ id: 'claude', status: 'available' }] };
      await openWith(
        withConversation({ prompt: 'Run', provider: 'retired', autoApprove: false, type: 'pty' })
      );

      expect(form().canSave).toBe(false);
      expect(latest!.saveError).toContain('agent is no longer available');
    });

    it('saves the chat UI a provider needs with the switch to it', async () => {
      await openWith(automation);
      await act(async () => form().initialConversation.setProvider('kimi'));

      expect(form().initialConversation.useChatUi).toBe(true);
      expect(saved().map((patch) => patch.conversationConfig)).toEqual([
        expect.objectContaining({ provider: 'kimi', type: 'acp' }),
      ]);
      expectStoredMatchesForm(1);
    });

    it('saves nothing when the terminal is chosen for a provider that needs the chat UI', async () => {
      mocks.providerId = 'kimi';
      await openWith(
        withConversation({
          prompt: 'Run the nightly checks',
          provider: 'kimi',
          autoApprove: false,
          type: 'acp',
          options: {},
        })
      );
      await act(async () => form().initialConversation.setUseChatUi(false));
      await rerender();

      expect(form().initialConversation.useChatUi).toBe(true);
      expect(mocks.updateAutomation).not.toHaveBeenCalled();
    });

    it('saves the model a provider switch clears', async () => {
      await openWith(
        withConversation({
          prompt: 'Run the nightly checks',
          provider: 'claude',
          autoApprove: false,
          type: 'pty',
          model: 'opus',
        })
      );
      expect(form().model).toBe('opus');
      await act(async () => form().initialConversation.setProvider('codex'));

      expect(form().model).toBeNull();
      expect(saved()[0]!.conversationConfig).not.toHaveProperty('model');
      expectStoredMatchesForm(1);
    });

    it("saves the new provider's options once its settings load", async () => {
      mocks.preferences = {
        version: '1',
        entries: {
          [JSON.stringify([formatHostRef(LOCAL_HOST_REF), 'codex'])]: {
            ...emptyProviderSettings,
            acp: { ...emptyProviderSettings.acp, options: { model: 'astra' } },
          },
        },
      };
      await openWith(
        withConversation({
          prompt: 'Run the nightly checks',
          provider: 'claude',
          autoApprove: false,
          type: 'acp',
          options: { model: 'sonnet' },
        })
      );
      mocks.preferencesReady = false;
      await act(async () => form().initialConversation.setProvider('codex'));
      expect(mocks.updateAutomation).not.toHaveBeenCalled();
      mocks.preferencesReady = true;
      await rerender();

      expect(form().initialConversation.options).toEqual({ model: 'astra' });
      expect(saved()[0]!.conversationConfig).toMatchObject({
        provider: 'codex',
        options: { model: 'astra' },
      });
      expectStoredMatchesForm(1);
    });

    it('saves what the chat UI changes about auto-approve and options', async () => {
      await openWith(
        withConversation({
          prompt: 'Run the nightly checks',
          provider: 'claude',
          autoApprove: true,
          type: 'pty',
        })
      );
      await act(async () => form().initialConversation.setUseChatUi(true));

      expect(form().initialConversation.autoApprove).toBe(false);
      expect(saved()[0]!.conversationConfig).toMatchObject({ type: 'acp', autoApprove: false });
      expectStoredMatchesForm(1);
    });

    it('saves the branch the checkout mode falls back to', async () => {
      await openWith(automation);
      await act(async () =>
        form().workspaceConfig.branchSelection.setCreateBranchAndWorktree(false)
      );

      expect(saved()[0]!.taskConfig.workspaceConfig.git).toEqual({
        kind: 'use-branch',
        branchName: 'main',
      });
      expectStoredMatchesForm(1);
    });

    describe('checking out a branch that already has a worktree', () => {
      // A run of the automation checked out "feature" in workspace ws-2.
      const checksOutFeature: Automation = {
        ...automation,
        taskConfig: {
          ...automation.taskConfig!,
          workspaceConfig: {
            version: '2',
            git: { kind: 'use-branch', branchName: 'feature' },
            workspace: { kind: 'new-worktree' },
          },
        },
      };

      it('opens without saving and without a blocked reason', async () => {
        await openWith(checksOutFeature);
        await rerender();

        expect(form().workspaceConfig.branchConflict?.workspaceId).toBe('ws-2');
        expect(form().canSave).toBe(true);
        expect(latest!.saveError).toBeNull();
        expect(mocks.updateAutomation).not.toHaveBeenCalled();
      });

      it('saves an auto-approve edit with the stored branch', async () => {
        await openWith(checksOutFeature);
        await act(async () => form().initialConversation.setAutoApprove(true));

        expect(saved()[0]!.conversationConfig).toMatchObject({ autoApprove: true });
        expect(saved()[0]!.taskConfig.workspaceConfig.git).toEqual({
          kind: 'use-branch',
          branchName: 'feature',
        });
        expectStoredMatchesForm(1);
      });

      it('saves a prompt edit on blur', async () => {
        await openWith(checksOutFeature);
        await act(async () => form().initialConversation.setPrompt('Check the feature branch'));
        await act(async () => latest!.handlePromptBlur());

        expect(saved()[0]!.conversationConfig).toMatchObject({
          prompt: 'Check the feature branch',
        });
        expectStoredMatchesForm(1);
      });

      it("does not save a checkout of another project's checked-out branch of the same name", async () => {
        // The workspace options mock serves every project, so project-2 also has a
        // "feature" branch checked out in a worktree.
        await openWith(checksOutFeature);
        await act(async () => form().setProjectId('project-2'));
        expect(saved()).toHaveLength(1);
        expect(saved()[0]!.projectId).toBe('project-2');
        expect(saved()[0]!.taskConfig.workspaceConfig.git.kind).toBe('create-branch');

        await act(async () =>
          form().workspaceConfig.branchSelection.setCreateBranchAndWorktree(false)
        );
        expect(saved()).toHaveLength(2);
        await act(async () =>
          form().workspaceConfig.branchSelection.setSelectedBranch({
            type: 'local',
            branch: 'feature',
          })
        );

        expect(form().effectiveProjectId).toBe('project-2');
        expect(form().workspaceConfig.branchConflict?.workspaceId).toBe('ws-2');
        expect(form().canSave).toBe(false);
        expect(latest!.saveError).toBe(
          'feature is already checked out in an existing workspace. Pick another branch or reuse that workspace in Workspace Settings.'
        );
        expect(saved()).toHaveLength(2);
      });

      it('says why a newly picked branch with a worktree is not saved', async () => {
        await openWith(automation);
        await act(async () =>
          form().workspaceConfig.branchSelection.setCreateBranchAndWorktree(false)
        );
        expect(saved()).toHaveLength(1);
        await act(async () =>
          form().workspaceConfig.branchSelection.setSelectedBranch({
            type: 'local',
            branch: 'feature',
          })
        );

        expect(form().canSave).toBe(false);
        expect(latest!.saveError).toBe(
          'feature is already checked out in an existing workspace. Pick another branch or reuse that workspace in Workspace Settings.'
        );
        expect(saved()).toHaveLength(1);
      });
    });

    it('says why a cleared prompt is not saved', async () => {
      await openWith(automation);
      await act(async () => form().initialConversation.setPrompt(''));
      await act(async () => latest!.handlePromptBlur());

      expect(latest!.saveError).toBe('Add a prompt to save the automation.');
      expect(mocks.updateAutomation).not.toHaveBeenCalled();
    });

    it('saves the workspace a preset resolves to', async () => {
      await openWith(automation);
      await act(async () => form().workspaceConfig.setPresetId('repo-root'));

      expect(saved()[0]!.taskConfig.workspaceConfig).toMatchObject({
        git: { kind: 'none' },
        workspace: { kind: 'repository-instance' },
      });
      expectStoredMatchesForm(1);
    });

    it('saves a switch to a folder that is not a repository once, as the form settles', async () => {
      await openWith(automation);
      // Not visited yet: no default branch, and the path inspection is still running.
      mocks.otherProject = {
        hasRepository: true,
        defaultBranch: undefined,
        currentBranch: null,
        loading: true,
        isUnborn: false,
      };
      await act(async () => form().setProjectId('project-2'));
      expect(form().canSave).toBe(false);
      expect(mocks.updateAutomation).not.toHaveBeenCalled();

      mocks.otherProject = {
        hasRepository: false,
        defaultBranch: undefined,
        currentBranch: null,
        loading: false,
        isUnborn: false,
      };
      await rerender();
      await rerender();

      expect(saved()[0]!.taskConfig.workspaceConfig).toMatchObject({
        git: { kind: 'none' },
        workspace: { kind: 'repository-instance' },
      });
      expectStoredMatchesForm(1);
    });

    const checkingOut: Automation = {
      ...automation,
      taskConfig: {
        ...automation.taskConfig!,
        workspaceConfig: {
          version: '2',
          git: { kind: 'use-branch', branchName: 'main' },
          workspace: { kind: 'new-worktree' },
        },
      },
    };

    it('saves a switch to a project whose HEAD turns out unborn once that HEAD is read', async () => {
      await openWith(automation);
      // The default branch is known; the HEAD read is still running.
      mocks.otherProject = {
        hasRepository: true,
        defaultBranch: { type: 'local', branch: 'main' },
        currentBranch: null,
        loading: true,
        isUnborn: false,
      };
      await act(async () => form().setProjectId('project-2'));
      expect(mocks.updateAutomation).not.toHaveBeenCalled();

      mocks.otherProject = {
        ...mocks.otherProject,
        currentBranch: 'main',
        isUnborn: true,
        loading: false,
      };
      await rerender();
      await rerender();

      expect(form().workspaceConfig.resolvedConfig).toMatchObject({
        git: { kind: 'none' },
        workspace: { kind: 'repository-instance' },
      });
      expectStoredMatchesForm(1);
    });

    it("saves a project switch once the project's git context has failed to load", async () => {
      await openWith(checkingOut);
      // A failed or disabled HEAD read leaves no current branch and is not loading.
      mocks.otherProject = {
        hasRepository: true,
        defaultBranch: { type: 'local', branch: 'main' },
        currentBranch: null,
        loading: false,
        isUnborn: false,
      };
      await act(async () => form().setProjectId('project-2'));

      expect(saved()[0]!.taskConfig.workspaceConfig.git).toMatchObject({
        kind: 'create-branch',
        fromBranch: { type: 'local', branch: 'main' },
      });
      expectStoredMatchesForm(1);
    });

    it("saves the agent installed on a switched project's host once that host's agents are known", async () => {
      providerHost.real = true;
      const installed = (ids: string[]) =>
        ['claude', 'kimi', 'codex'].map((id) => ({
          id,
          status: ids.includes(id) ? 'available' : 'missing',
        }));
      providerHost.statuses = { local: installed(['claude', 'kimi', 'codex']) };
      mocks.getProjectSshConnectionId.mockImplementation((projectId: string) =>
        projectId === 'project-2' ? 'remote-1' : undefined
      );
      await openWith(automation);
      expect(form().provider).toBe('claude');

      await act(async () => form().setProjectId('project-2'));
      expect(mocks.updateAutomation).not.toHaveBeenCalled();

      // The default agent is not installed on the other host.
      providerHost.statuses = { ...providerHost.statuses, 'remote-1': installed(['codex']) };
      await rerender();
      await rerender();

      expect(form().provider).toBe('codex');
      expectStoredMatchesForm(1);
    });

    describe('switching projects', () => {
      type GitContext = NonNullable<typeof mocks.firstProject>;
      const plainDirectory: GitContext = {
        hasRepository: false,
        defaultBranch: undefined,
        currentBranch: null,
        isUnborn: false,
      };
      const onDefaultBranch: GitContext = {
        hasRepository: true,
        defaultBranch: { type: 'local', branch: 'main' },
        currentBranch: 'main',
        isUnborn: false,
      };
      const onFeatureBranch: GitContext = { ...onDefaultBranch, currentBranch: 'feature-x' };
      const unbornHead: GitContext = {
        hasRepository: true,
        defaultBranch: undefined,
        currentBranch: 'main',
        isUnborn: true,
      };
      const checksOutMain: Automation = {
        ...automation,
        taskConfig: {
          ...automation.taskConfig!,
          workspaceConfig: {
            version: '2',
            git: { kind: 'use-branch', branchName: 'main' },
            workspace: { kind: 'new-worktree' },
          },
        },
      };
      const withoutBranchName = (config: StoredAutomationTaskConfig['workspaceConfig']) =>
        config.git.kind === 'create-branch'
          ? { ...config, git: { ...config.git, branchName: undefined } }
          : config;

      let created: AutomationFormState | undefined;
      function NewAutomationProbe() {
        created = useAutomationFormState();
        return null;
      }
      /** What New Automation stores when it is created directly on the second project. */
      async function newAutomationOn(target: GitContext) {
        mocks.otherProject = { ...target, loading: false };
        mocks.firstAvailableProjectId = 'project-2';
        const container = document.createElement('div');
        document.body.append(container);
        const newRoot = createRoot(container);
        await act(async () => newRoot.render(React.createElement(NewAutomationProbe)));
        const config = created!.buildTaskConfig()!.workspaceConfig;
        act(() => newRoot.unmount());
        mocks.firstAvailableProjectId = 'project-1';
        return withoutBranchName(config);
      }

      const switches: Array<[string, GitContext, Automation, GitContext, string?]> = [
        [
          'a plain directory to a repository on its default branch',
          plainDirectory,
          inRepository,
          onDefaultBranch,
        ],
        [
          'a plain directory to a repository on another branch',
          plainDirectory,
          inRepository,
          onFeatureBranch,
        ],
        ['a repository to a plain directory', onDefaultBranch, automation, plainDirectory],
        [
          'a repository to a repository on another branch',
          onDefaultBranch,
          automation,
          onFeatureBranch,
        ],
        [
          'a repository checked out by the automation to another repository',
          onDefaultBranch,
          checksOutMain,
          onFeatureBranch,
        ],
        [
          'a repository with no commits to a repository on another branch',
          unbornHead,
          inRepository,
          onFeatureBranch,
        ],
        ['a repository to a repository with no commits', onDefaultBranch, automation, unbornHead],
        [
          'a repository to a repository on another host',
          onDefaultBranch,
          automation,
          onFeatureBranch,
          'remote-1',
        ],
      ];
      it("starts from the new project's defaults after the branch mode was changed on the old one", async () => {
        const expected = await newAutomationOn(onFeatureBranch);
        await openWith(automation);
        await act(async () =>
          form().workspaceConfig.branchSelection.setCreateBranchAndWorktree(false)
        );
        expect(saved()[0]!.taskConfig.workspaceConfig.git.kind).toBe('use-branch');

        await act(async () => form().setProjectId('project-2'));

        expect(withoutBranchName(saved()[1]!.taskConfig.workspaceConfig)).toEqual(expected);
        expectStoredMatchesForm(2);
      });

      it.each(switches)(
        'stores what New Automation on the target stores when switching from %s',
        async (_, source, stored, target, host) => {
          mocks.getProjectSshConnectionId.mockImplementation((projectId: string) =>
            projectId === 'project-2' ? host : undefined
          );
          const expected = await newAutomationOn(target);
          mocks.firstProject = source;
          await openWith(stored);

          await act(async () => form().setProjectId('project-2'));
          await rerender();
          // The automations query refetches and hands the view the saved automation.
          const [patch] = saved();
          opened = { ...opened, automation: { ...opened.automation, ...patch } };
          await rerender();
          await rerender();

          expect(withoutBranchName(saved()[0]!.taskConfig.workspaceConfig)).toEqual(expected);
          expectStoredMatchesForm(1);
        }
      );
    });

    it('keeps the form as it saved it when the stored automation refreshes', async () => {
      await openWith(inRepository);
      await act(async () => form().setProjectId('project-2'));
      expectStoredMatchesForm(1);
      const shown = JSON.stringify(form().workspaceConfig.resolvedConfig);

      // The automations query refetches and hands the view the saved automation.
      const [patch] = saved();
      opened = {
        ...opened,
        automation: { ...opened.automation, ...patch, revision: opened.automation.revision + 1 },
      };
      await rerender();
      await rerender();

      expect(JSON.stringify(form().workspaceConfig.resolvedConfig)).toBe(shown);
      expectStoredMatchesForm(1);
    });

    const inWorktree: Automation = {
      ...inRepository,
      taskConfig: {
        ...inRepository.taskConfig!,
        workspaceConfig: {
          version: '2',
          git: { kind: 'none' },
          workspace: { kind: 'repository-instance', workspaceId: 'ws-2' },
        },
      },
    };
    const savedWorkspaces = () =>
      saved().map((patch) => patch.taskConfig.workspaceConfig.workspace);

    it('saves the worktree picked to reuse, not the repository root', async () => {
      await openWith(inRepository);
      await act(async () => form().workspaceConfig.setSelectedWorkspaceId('ws-2'));

      expect(savedWorkspaces()).toEqual([{ kind: 'repository-instance', workspaceId: 'ws-2' }]);
      expectStoredMatchesForm(1);
    });

    it.each(['workspace-1', 'ws-2', 'ws-archived', 'ws-unlinked', 'ws-adopted'])(
      'stores %s when it is picked to reuse',
      async (workspaceId) => {
        await openWith({
          ...inRepository,
          taskConfig: {
            ...inRepository.taskConfig!,
            workspaceConfig: {
              version: '2',
              git: { kind: 'none' },
              workspace: {
                kind: 'repository-instance',
                workspaceId: workspaceId === 'ws-2' ? 'workspace-1' : 'ws-2',
              },
            },
          },
        });
        await act(async () => form().workspaceConfig.setSelectedWorkspaceId(workspaceId));

        expect(savedWorkspaces()).toEqual([{ kind: 'repository-instance', workspaceId }]);
        expectStoredMatchesForm(1);
      }
    );

    it('keeps the worktree an automation reuses when another setting is edited', async () => {
      await openWith(inWorktree);
      expect(form().workspaceConfig.selectedWorkspaceId).toBe('ws-2');
      await act(async () => form().initialConversation.setAutoApprove(true));

      expect(savedWorkspaces()).toEqual([{ kind: 'repository-instance', workspaceId: 'ws-2' }]);
      // A new automation is created from the same config.
      expect(form().buildTaskConfig()?.workspaceConfig.workspace).toEqual({
        kind: 'repository-instance',
        workspaceId: 'ws-2',
      });
    });

    it('saves an edit in the render it lands in, so closing right after keeps it', async () => {
      await openWith(automation);
      const before = renders;
      await act(async () => form().initialConversation.setAutoApprove(true));
      // The edit's own render saved it; no further render is needed.
      expect(renders - before).toBe(1);
      expect(saved()[0]!.conversationConfig).toMatchObject({ autoApprove: true });

      act(() => root.unmount());
      root = createRoot(document.getElementById('root') as HTMLDivElement);
      expect(saved()).toHaveLength(1);
    });

    it('drops an edit made while the form cannot be saved when the sheet closes', async () => {
      mocks.hasRemote = false;
      await openWith({
        ...automation,
        taskConfig: {
          ...automation.taskConfig!,
          workspaceConfig: {
            version: '2',
            git: {
              kind: 'create-branch',
              branchName: 'proj/nightly-stored',
              fromBranch: { type: 'local', branch: 'main' },
              pushBranch: true,
            },
            workspace: { kind: 'new-worktree' },
          },
        },
      });
      expect(form().canSave).toBe(false);
      await act(async () =>
        form().workspaceConfig.branchSelection.setSelectedBranch({
          type: 'local',
          branch: 'develop',
        })
      );
      act(() => root.unmount());
      root = createRoot(document.getElementById('root') as HTMLDivElement);

      expect(mocks.updateAutomation).not.toHaveBeenCalled();
    });

    it('does not save an environment change that lands after an edit was saved', async () => {
      await openWith(automation);
      await act(async () => form().workspaceConfig.branchSelection.setPushBranch(true));
      expectStoredMatchesForm(1);

      mocks.hasRemote = false;
      await rerender();
      mocks.hasRepository = false;
      await rerender();

      expect(saved()).toHaveLength(1);
    });

    // Every setter the settings controls call: each edit is saved once, as the form shows it.
    const setters: Array<[string, Automation, (state: AutomationFormState) => void]> = [
      ['setProjectId', automation, (state) => state.setProjectId('project-2')],
      ['setProvider', automation, (state) => state.initialConversation.setProvider('codex')],
      ['setModel', automation, (state) => state.initialConversation.setModel('opus')],
      ['setAutoApprove', automation, (state) => state.initialConversation.setAutoApprove(true)],
      ['setUseChatUi', automation, (state) => state.initialConversation.setUseChatUi(true)],
      ['setOption', automation, (state) => state.initialConversation.setOption('effort', 'high')],
      ['setMode', inRepository, (state) => state.workspaceConfig.setMode('new-worktree')],
      ['setPresetId', automation, (state) => state.workspaceConfig.setPresetId('repo-root')],
      [
        'setSelectedWorkspaceId',
        inRepository,
        (state) => state.workspaceConfig.setSelectedWorkspaceId('ws-2'),
      ],
      [
        'setSelectedBranch',
        automation,
        (state) =>
          state.workspaceConfig.branchSelection.setSelectedBranch({
            type: 'local',
            branch: 'develop',
          }),
      ],
      [
        'setPushBranch',
        automation,
        (state) => state.workspaceConfig.branchSelection.setPushBranch(true),
      ],
      [
        'setCreateBranchAndWorktree',
        automation,
        (state) => state.workspaceConfig.branchSelection.setCreateBranchAndWorktree(false),
      ],
    ];
    it.each(setters)(
      'saves an edit made with %s once, as the form shows it',
      async (_, stored, set) => {
        await openWith(stored);
        const before = JSON.stringify([
          form().buildConversationConfig(),
          form().buildTaskConfig(),
          form().effectiveProjectId,
          form().workspaceConfig.resolvedConfig,
          form().initialConversation.options,
        ]);
        await act(async () => set(form()));
        await rerender();

        expect(
          JSON.stringify([
            form().buildConversationConfig(),
            form().buildTaskConfig(),
            form().effectiveProjectId,
            form().workspaceConfig.resolvedConfig,
            form().initialConversation.options,
          ])
        ).not.toBe(before);
        expectStoredMatchesForm(1);
      }
    );
  });

  describe('the schedule', () => {
    const rerender = () => act(async () => root.render(React.createElement(AutomationEditProbe)));
    const form = () => latest!.formState;
    const patches = () =>
      (
        mocks.updateAutomation.mock.calls as unknown as Array<
          [
            {
              patch: {
                name?: string;
                triggerConfig?: { expr: string };
                conversationConfig?: ConversationConfig;
              };
            },
          ]
        >
      ).map(([call]) => call.patch);
    const failNextSave = () =>
      mocks.updateAutomation.mockImplementationOnce(async () => {
        throw new Error('Wire transport disconnected');
      });
    async function openWith(stored: Automation) {
      succeeded();
      opened = { automation: stored, editable: true };
      await rerender();
      await rerender();
    }
    const pick = (expr: string) => act(async () => latest!.setCronExpr(expr));
    const neverRunsReason =
      'February has no 30th, so this schedule never runs. Pick another day to save your changes.';

    it('says why an automation stored with a schedule that never runs cannot be saved', async () => {
      await openWith({ ...automation, triggerConfig: { expr: '0 9 30 2 *', tz: 'UTC' } });

      expect(mocks.updateAutomation).not.toHaveBeenCalled();
      expect(form().canSave).toBe(false);
      expect(latest?.saveError).toBe(neverRunsReason);
    });

    it('holds an edit made while the schedule never runs and saves it once a day is picked', async () => {
      await openWith(automation);
      // Picked before the picker offered only the days a month has, or stored so.
      await act(async () => form().setCronExpr('0 9 30 2 *'));
      await rerender();
      await act(async () => form().initialConversation.setAutoApprove(true));
      await rerender();
      expect(mocks.updateAutomation).not.toHaveBeenCalled();
      expect(latest?.saveError).toBe(neverRunsReason);

      await pick('0 9 28 2 *');
      await rerender();

      expect(latest?.saveError).toBeNull();
      expect(patches()).toEqual([
        { triggerConfig: { expr: '0 9 28 2 *', tz: 'UTC' } },
        expect.objectContaining({
          triggerConfig: { expr: '0 9 28 2 *', tz: 'UTC' },
          conversationConfig: expect.objectContaining({ autoApprove: true }),
        }),
      ]);
    });

    it('checks the schedule once per schedule change, not on every keystroke', async () => {
      await openWith({ ...automation, triggerConfig: { expr: '0 9 30 2 *', tz: 'UTC' } });
      const before = scheduleChecks.count;
      for (const text of ['R', 'Ru', 'Run the checks']) {
        await act(async () => form().initialConversation.setPrompt(text));
      }
      await act(async () => form().setName('Nightly checks'));
      await rerender();

      expect(scheduleChecks.count).toBe(before);
      expect(latest?.saveError).toBe(neverRunsReason);

      await act(async () => form().setCronExpr('0 9 28 2 *'));
      expect(scheduleChecks.count).toBe(before + 1);
      expect(latest?.saveError).toBeNull();
    });

    it('saves a picked schedule once, on its own', async () => {
      await openWith(automation);
      await pick('0 4 * * *');
      await rerender();
      await act(async () => latest?.handlePromptBlur());

      expect(patches()).toEqual([{ triggerConfig: { expr: '0 4 * * *', tz: 'UTC' } }]);
    });

    it('retries a schedule whose save failed when the prompt is left', async () => {
      await openWith(automation);
      failNextSave();
      await pick('0 4 * * *');
      await rerender();
      await act(async () => latest?.handlePromptBlur());

      expect(patches()).toHaveLength(2);
      expect(patches()[1]).toEqual(
        expect.objectContaining({
          triggerConfig: { expr: '0 4 * * *', tz: 'UTC' },
          conversationConfig: expect.objectContaining({ prompt: 'Run the nightly checks' }),
        })
      );
      // Once it is saved, leaving the prompt again writes nothing.
      await act(async () => latest?.handlePromptBlur());
      expect(patches()).toHaveLength(2);
    });

    it('retries an edit whose save failed even when a schedule save follows it', async () => {
      await openWith(automation);
      failNextSave();
      await act(async () => form().initialConversation.setAutoApprove(true));
      await pick('0 4 * * *');
      await rerender();
      await act(async () => latest?.handlePromptBlur());

      expect(patches()).toHaveLength(3);
      expect(patches()[2]).toEqual(
        expect.objectContaining({
          triggerConfig: { expr: '0 4 * * *', tz: 'UTC' },
          conversationConfig: expect.objectContaining({ autoApprove: true }),
        })
      );
    });

    it('retries a name whose save failed when the prompt is left', async () => {
      await openWith(automation);
      failNextSave();
      await act(async () => form().setName('Weekly'));
      await act(async () => latest?.handleNameBlur());
      await rerender();
      await act(async () => latest?.handlePromptBlur());

      expect(patches()).toEqual([
        { name: 'Weekly' },
        expect.objectContaining({ name: 'Weekly', triggerConfig: automation.triggerConfig }),
      ]);
    });
  });
});

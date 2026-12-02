import type { PromptEditorRef } from '@emdash/ui/react/components';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAutomationSettingsAutoSave } from '@core/features/automations/browser/useAutomationSettingsAutoSave';
import type {
  ProviderPreferencePatch,
  ProviderSettingsSnapshot,
} from '@core/features/conversations/api/provider-settings';
import type { Automation } from '@core/primitives/automations/api';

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
  preferencesReady: true,
  preferences: { version: '1', entries: {} } as {
    version: string;
    entries: Record<string, ProviderSettingsSnapshot>;
  },
}));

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
    data: [
      {
        id: mocks.providerId,
        capabilities: {
          acp: { kind: mocks.acpKind },
          autoApprove: { kind: mocks.autoApproveKind },
          models: { kind: 'none' },
        },
      },
    ],
  }),
}));

vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { warn: vi.fn() },
}));

vi.mock('@core/features/conversations/api/browser/use-effective-provider', () => ({
  useEffectiveProvider: () => ({
    providerId: mocks.providerId,
    setProviderOverride: mocks.setProviderOverride,
    createDisabled: false,
  }),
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
  asAvailableProject: vi.fn(() => ({})),
  firstAvailableProjectId: () => 'project-1',
  projectData: () => ({ repositoryWorkspaceId: 'workspace-1' }),
  getProjectStore: vi.fn(() => undefined),
  getProjectViewStore: vi.fn(() => undefined),
}));

vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: (key: string) => ({
    value:
      key === 'project'
        ? { branchPrefix: 'app', appendRandomBranchSuffix: true, pushOnCreate: false }
        : mocks.preferredConversationType,
    isLoading: false,
    isSaving: false,
    updateAsync: async () => {},
  }),
}));

vi.mock('@core/features/tasks/api/browser/create-task-modal/use-project-git-context', () => ({
  useProjectGitContext: () => ({
    defaultBranch: { type: 'local', branch: 'main' },
    hasRepository: true,
    isUnborn: false,
    currentBranch: 'main',
    repositoryWorkspaceId: 'workspace-1',
  }),
}));

vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => ({
    baseRemote: { name: 'origin', url: 'https://github.com/acme/repo.git' },
    pushRemote: { name: 'origin', url: 'https://github.com/acme/repo.git' },
    remotesObservation: { kind: 'fresh' },
    localBranches: [],
  }),
}));

vi.mock('@core/features/tasks/api/browser/create-task-modal/use-project-workspace-options', () => ({
  useProjectWorkspaceOptions: () => ({ data: [], isLoading: false }),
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
function AutomationEditProbe() {
  latest = useAutomationSettingsAutoSave(automation);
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
    mocks.updateAutomation.mockClear();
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
});

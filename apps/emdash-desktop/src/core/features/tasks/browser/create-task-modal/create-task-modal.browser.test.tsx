import '@emdash/ui/style.css';
import { Dialog } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  BRANCH_EXISTS_REASON,
  MISSING_PUSH_REMOTE_REASON,
} from '@core/features/tasks/api/browser/create-task-modal/use-workspace-config';
import { confirmRegistry } from '@core/primitives/keybindings/browser/confirm-registry';
import { CreateTaskModal } from './create-task-modal';

const mocks = vi.hoisted(() => ({
  provider: 'gitlab',
  supported: true,
  account: vi.fn(),
  accounts: vi.fn(),
  select: vi.fn(),
  list: vi.fn(),
  missingBranch: false,
  branchNameTaken: false,
  missingPushRemote: false,
  stalePushRemote: null as string | null,
  pushRemotePending: false,
  hostDisabled: false,
  canCreate: false,
  create: vi.fn(),
}));
const repositoryUrl = 'https://gitlab.com/group/nested/repo';
const mr = {
  provider: 'gitlab',
  url: `${repositoryUrl}/-/merge_requests/42`,
  repositoryUrl,
  identifier: '!42',
  title: 'Review the MR',
  headRefName: 'feature/review',
  status: 'open',
  isDraft: false,
  author: null,
};
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectStore: () => ({}),
  projectData: () => ({ path: '/repo' }),
  getProjectViewStore: () => ({}),
  firstAvailableProjectId: () => 'project-1',
  getProjectSettingsStore: () => undefined,
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => ({
    pullRequestRepositoryUrl: repositoryUrl,
    canonicalRepositoryUrl: repositoryUrl,
    providerRepository: {
      provider: mocks.provider,
      capabilities: { pullRequests: mocks.supported },
    },
  }),
}));
vi.mock('@core/features/tasks/api/browser/create-task-modal/use-project-git-context', () => ({
  useProjectGitContext: () => ({ hasRepository: true, isUnborn: false }),
}));
vi.mock('@core/features/integrations/api/browser/use-connected-issue-providers', () => ({
  useConnectedIssueProviders: () => ({ connectedProviders: [], hasAnyIssueIntegration: false }),
}));
vi.mock('@core/features/tasks/api/browser/hooks/useTaskSettings', () => ({
  useTaskSettings: () => ({}),
}));
vi.mock('./use-create-task-state', async () => {
  const { useState } = await import('react');
  return {
    useCreateTaskState: () => {
      const [linkedType, setLinkedType] = useState<string | null>(null);
      const [linkedPR, setLinkedPR] = useState(null);
      return {
        workspaceConfig: {
          missingBranch: mocks.missingBranch,
          branchNameTaken: mocks.branchNameTaken,
          missingPushRemote: mocks.missingPushRemote,
          stalePushRemote: mocks.stalePushRemote,
          pushRemotePending: mocks.pushRemotePending,
        },
        linkedType,
        setLinkedType,
        linkedPR,
        setLinkedPR: (value: null) => {
          mocks.select(value);
          setLinkedPR(value);
        },
      };
    },
  };
});
vi.mock('./use-create-task-callback', () => ({
  useCreateTaskCallback: () => ({ canCreate: mocks.canCreate, handleCreateTask: mocks.create }),
}));
vi.mock('./task-name-field', () => ({ TaskNameField: () => null }));
vi.mock('./issue-combobox-field', () => ({ IssueComboboxField: () => null }));
vi.mock(
  '@core/features/tasks/contributions/browser/task-config/initial-conversation-section',
  () => ({ useInitialConversationState: () => ({}) })
);
vi.mock('@core/features/tasks/contributions/browser/task-config/task-state-context', () => ({
  TaskStateProvider: () => null,
}));
vi.mock('@core/features/tasks/contributions/browser/task-config/task-config-panel', () => ({
  TaskConfigPanel: () => null,
}));
vi.mock('@core/features/tasks/contributions/browser/task-config/conversation-field', () => ({
  ConversationField: () => null,
}));
vi.mock(
  '@core/features/tasks/contributions/browser/task-config/workspace-settings-section',
  () => ({ WorkspaceSettingsSection: () => null })
);
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  taskHostActionAvailability: () => ({ kind: mocks.hostDisabled ? 'disabled' : 'enabled' }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({}),
  useOpenModal: () => vi.fn(),
}));
vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({}),
}));
vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({}),
}));
// The real ConfirmButton registers the app.confirm (Ctrl+Enter) action; only its
// key hint, which needs the keybinding service, is stubbed.
vi.mock('@core/primitives/keybindings/browser/shortcut', () => ({ BoundShortcut: () => null }));
vi.mock('@core/features/integrations/api/browser/use-project-account', () => ({
  useProjectAccount: (...args: unknown[]) => {
    mocks.account(...args);
    return { value: {}, provenance: { kind: 'set' } };
  },
}));
vi.mock('@core/features/integrations/api/browser/use-provider-accounts', () => ({
  useAccounts: (...args: unknown[]) => {
    mocks.accounts(...args);
    return { data: [{}] };
  },
}));
vi.mock('@core/features/integrations/contributions/browser/integrations-provider', () => ({
  useIntegrationsContext: () => ({
    integrationById: { gitlab: { name: 'GitLab' }, github: { name: 'GitHub' } },
  }),
}));
vi.mock('@core/primitives/wire/browser/use-remote-model-state', () => ({
  useRemoteModelState: () => ({ value: { revision: 1, phase: 'idle' }, isLoading: false }),
}));
vi.mock('@core/services/pull-requests/api/client', () => ({
  getPullRequestsRuntimeClient: async () => ({ listPullRequests: mocks.list }),
}));

vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: {
    getLiveActionDisabledReason: () => 'Host is unavailable.',
    defaultLiveActionDisabledReason: 'Host is unavailable.',
  },
}));
vi.mock('@core/features/integrations/contributions/browser/account-state', () => ({
  ProviderAccountStateEmpty: () => null,
}));
vi.mock('@core/features/integrations/contributions/browser/integration-icon', () => ({
  IntegrationIcon: () => null,
}));

let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  mocks.provider = 'gitlab';
  mocks.supported = true;
  mocks.missingBranch = false;
  mocks.branchNameTaken = false;
  mocks.missingPushRemote = false;
  mocks.stalePushRemote = null;
  mocks.pushRemotePending = false;
  mocks.hostDisabled = false;
  mocks.canCreate = false;
  mocks.list.mockResolvedValue({ success: true, data: { prs: [mr] } });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});
async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Dialog.Root open>
          <Dialog.Content>
            <CreateTaskModal projectId="project-1" />
          </Dialog.Content>
        </Dialog.Root>
      </QueryClientProvider>
    )
  );
}
it('enables GitLab MR selection and routes account and inventory reads to GitLab', async () => {
  await render();
  const toggle = page.getByRole('button', { name: 'Merge Request', exact: true });
  await expect.element(toggle).toBeEnabled();
  await toggle.click();
  await page.getByText(/Select an MR from/).click();
  await expect.element(page.getByPlaceholder('Search merge requests…')).toBeVisible();
  await page.getByRole('option', { name: /Review the MR/ }).click();
  expect(mocks.select).toHaveBeenCalledWith(mr);
  expect(mocks.account).toHaveBeenCalledWith('project-1', 'gitlab', {
    repository: { kind: 'project' },
  });
  expect(mocks.accounts).toHaveBeenCalledWith('gitlab');
  expect(mocks.list).toHaveBeenCalledWith(
    expect.objectContaining({ repositoryUrls: [repositoryUrl] })
  );
  expect(host.textContent).not.toContain('Pull Request');
});
it('disables request selection when the repository lacks the capability', async () => {
  mocks.supported = false;
  await render();
  await expect
    .element(page.getByRole('button', { name: 'Merge Request', exact: true }))
    .toBeDisabled();
  expect(mocks.list).not.toHaveBeenCalled();
});
it('retains Pull Request terminology for GitHub', async () => {
  mocks.provider = 'github';
  await render();
  await expect
    .element(page.getByRole('button', { name: 'Pull Request', exact: true }))
    .toBeEnabled();
});
it('explains a Create blocked on an unresolved base branch', async () => {
  mocks.missingBranch = true;
  await render();
  const create = page.getByRole('button', { name: /^Create\b/ });
  await expect.element(create).toBeDisabled();
  await expect.element(create).toHaveAttribute('title', 'Select a branch in Workspace Settings.');
  await expect
    .element(create)
    .toHaveAccessibleName('Create. Select a branch in Workspace Settings.');
});
it('explains a Create blocked on a branch name that is taken', async () => {
  mocks.branchNameTaken = true;
  await render();
  const create = page.getByRole('button', { name: /^Create\b/ });
  await expect.element(create).toBeDisabled();
  await expect.element(create).toHaveAccessibleName(`Create. ${BRANCH_EXISTS_REASON}`);
  // The branch field can be behind the other tab, so the reason must also be in the footer.
  await expect
    .element(page.getByRole('status').filter({ hasText: BRANCH_EXISTS_REASON }))
    .toBeVisible();
});
// Mirrors the app.confirm command: run the topmost confirm action only when it is enabled.
function pressConfirmShortcut() {
  const action = confirmRegistry.current;
  if (action?.isEnabled()) action.trigger();
}
it('shows why Create is blocked by a missing push remote and refuses to submit', async () => {
  mocks.missingPushRemote = true;
  mocks.canCreate = true;
  await render();
  const create = page.getByRole('button', { name: /^Create\b/ });
  await expect.element(create).toBeDisabled();
  await expect.element(create).toHaveAccessibleName(`Create. ${MISSING_PUSH_REMOTE_REASON}`);
  // A disabled button shows no tooltip, so the reason must be on screen.
  const reason = page.getByRole('status').filter({ hasText: MISSING_PUSH_REMOTE_REASON });
  await expect.element(reason).toBeVisible();
  await expect.element(create).toHaveAccessibleDescription(MISSING_PUSH_REMOTE_REASON);

  pressConfirmShortcut();
  expect(mocks.create).not.toHaveBeenCalled();
});
it('names a deleted pinned push remote when Create is blocked', async () => {
  mocks.missingPushRemote = true;
  mocks.stalePushRemote = 'fork';
  mocks.canCreate = true;
  await render();
  const reason =
    'Pinned push remote "fork" no longer exists. Turn off "Push branch to remote" or update Project Settings.';
  const create = page.getByRole('button', { name: /^Create\b/ });
  await expect.element(create).toBeDisabled();
  await expect.element(create).toHaveAccessibleName(`Create. ${reason}`);
  await expect.element(page.getByRole('status').filter({ hasText: reason })).toBeVisible();
  pressConfirmShortcut();
  expect(mocks.create).not.toHaveBeenCalled();
});
it('submits with the confirm shortcut when nothing blocks Create', async () => {
  mocks.canCreate = true;
  await render();
  await expect.element(page.getByRole('button', { name: 'Create', exact: true })).toBeEnabled();
  expect(page.getByText(MISSING_PUSH_REMOTE_REASON).query()).toBeNull();

  pressConfirmShortcut();
  expect(mocks.create).toHaveBeenCalledTimes(1);
});
it('leaves Create without a reason when a branch is selected', async () => {
  await render();
  const create = page.getByRole('button', { name: 'Create', exact: true });
  await expect.element(create).not.toHaveAttribute('title');
});

it('shows checking remotes before the missing branch reason while both load', async () => {
  mocks.missingBranch = true;
  mocks.pushRemotePending = true;
  mocks.canCreate = true;
  await render();
  const create = page.getByRole('button', { name: /^Create\b/ });
  await expect.element(create).toBeDisabled();
  await expect
    .element(page.getByRole('status').filter({ hasText: 'Checking repository remotes…' }))
    .toBeVisible();
  await expect.element(create).toHaveAccessibleName('Create. Checking repository remotes…');
});

it('keeps a non-push blocked reason out of the footer while remotes load', async () => {
  mocks.hostDisabled = true;
  mocks.pushRemotePending = true;
  mocks.canCreate = true;
  await render();
  const create = page.getByRole('button', { name: /^Create\b/ });
  await expect.element(create).toBeDisabled();
  await expect.element(create).toHaveAccessibleName('Create. Host is unavailable.');
  expect(page.getByRole('status').filter({ hasText: 'Host is unavailable.' }).query()).toBeNull();
});

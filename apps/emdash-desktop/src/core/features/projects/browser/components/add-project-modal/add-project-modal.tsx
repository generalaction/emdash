import { hostRef } from '@emdash/core/primitives/host/api';
import { Dialog, Input, ModalLayout, SelectableCard, toast } from '@emdash/ui/react/primitives';
import { useQuery } from '@tanstack/react-query';
import { DownloadIcon, FolderOpenIcon, PlusIcon } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAccounts } from '@core/features/integrations/api/browser/use-provider-accounts';
import { deriveConnectionMachineStatusKind } from '@core/features/machines/api/browser/machine-status-kind';
import { getMachinesStore } from '@core/features/machines/contributions/app-stores';
import type { ProjectHostParams } from '@core/features/projects/api';
import { getProjectsWireClient } from '@core/features/projects/api/browser/client';
import {
  getProjectManagerStore,
  getProjectSettingsStore,
} from '@core/features/projects/api/browser/stores/project-selectors';
import type {
  ModeData as ProjectCreationModeData,
  ProjectType,
} from '@core/features/projects/browser/stores/project-creation-types';
import { projectViewDef } from '@core/features/projects/contributions/views';
import { settingsViewDef } from '@core/features/settings/contributions/views';
import { useModalController, useOpenModal } from '@core/manifests/browser/modal-api';
import { isGitHubAccountSummary } from '@core/primitives/github/api';
import { ConfirmButton } from '@core/primitives/keybindings/browser/confirm-button';
import { log } from '@core/primitives/logging/browser/logger';
import { defineModal } from '@core/primitives/modals/react';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import { basenameFromAnyPath } from '@core/primitives/path-name/api';
import { createRequiredProviderAccountSelectState } from '@core/primitives/provider-accounts/api/account-select-state';
import type { SshConfig } from '@core/primitives/ssh/api';
import { useRemoteModelState } from '@core/primitives/wire/browser/use-remote-model-state';
import { hostsContract, type HostAvailabilityState } from '@core/services/hosts/api';
import { getHostAvailabilityRemote } from '@core/services/hosts/api/client';
import { ClonePanel, CreateRepositoryPanel, PickExistingPanel } from './content';
import { LocationSelector } from './location-selector';
import { extractRepoName, resolvePickTarget, useCloneMode, useCreateRepositoryMode } from './modes';
import { UntrustedRepositoryNotice } from './untrusted-repository-notice';
import { useProjectName } from './use-project-name';

export type Strategy = 'local' | 'ssh';

export type Mode = 'pick' | 'create' | 'clone';
type MachineOption = SshConfig & { id: string };

export interface AddProjectModalProps {
  strategy?: Strategy;
  mode?: Mode;
  connectionId?: string;
  initialPath?: string;
}

export const AddProjectModal = observer(function AddProjectModal({
  strategy: strategyProp,
  mode: modeProp,
  connectionId: connectionIdProp,
  initialPath = '',
}: AddProjectModalProps) {
  const modal = useModalController('addProjectModal');
  const [strategy, setStrategy] = useState<Strategy>(strategyProp ?? 'local');
  const [mode, setMode] = useState<Mode>(modeProp ?? 'pick');
  const [connectionId, setConnectionId] = useState<string | undefined>(connectionIdProp);
  const [submitState, setSubmitState] = useState<'idle' | 'creating'>('idle');
  const { connections } = getMachinesStore();
  const availableConnections = useMemo(
    () =>
      connections.filter((connection): connection is MachineOption => connection.id !== undefined),
    [connections]
  );
  const availableConnectionIds = useMemo(
    () => availableConnections.map((connection) => connection.id),
    [availableConnections]
  );
  const selectedConnectionId =
    strategy === 'ssh' ? (connectionId ?? availableConnectionIds[0]) : connectionId;
  const [observedAvailability, setObservedAvailability] = useState<{
    connectionId: string;
    state: HostAvailabilityState | undefined;
  } | null>(null);
  const remoteHostState =
    strategy === 'ssh' &&
    selectedConnectionId &&
    observedAvailability?.connectionId === selectedConnectionId
      ? observedAvailability.state
      : undefined;
  const isRemoteHostReady = strategy === 'local' || remoteHostState?.kind === 'ready';
  const remoteHostGeneration =
    remoteHostState?.kind === 'ready' ? remoteHostState.generation : null;

  const { navigate } = useNavigate();

  const openProjectConfigImportModal = useOpenModal('projectConfigImportModal');
  const openIntegrationSetup = useOpenModal('integrationSetupModal');
  const openConfirmAction = useOpenModal('confirmActionModal');
  const getProjectsClient = useCallback(async () => await getProjectsWireClient(), []);

  const maybeShowProjectConfigImportPrompt = async (projectId: string) => {
    const projectManager = getProjectManagerStore();
    await projectManager.hydrateProjectContext(projectId).catch((error) => {
      log.error(error);
    });

    const settingsStore = getProjectSettingsStore(projectId);
    if (!settingsStore) return;

    await settingsStore.load();
    if (!settingsStore.shouldPromptConfigMigration) return;

    const migrations = settingsStore.configMigrations ?? [];
    if (migrations.length === 0) return;

    const outcome = await openProjectConfigImportModal({
      migrations,
      migrateProjectConfig: (request) => settingsStore.migrateProjectConfig(request),
    });
    if (outcome.success) {
      toast(`${outcome.data.migration.label} config imported`, {
        description: `${outcome.data.migration.files.join(', ')} was imported successfully.`,
      });
    }
  };

  const defaultRepositoriesRootQuery = useQuery({
    queryKey: [
      'projectDefaultRepositoriesRoot',
      strategy,
      selectedConnectionId,
      remoteHostGeneration,
    ],
    queryFn: async () => {
      let host: ProjectHostParams = { type: 'local' };
      if (strategy === 'ssh') {
        if (!selectedConnectionId) {
          throw new Error('Select a machine connection before resolving the repositories root.');
        }
        host = { type: 'ssh', connectionId: selectedConnectionId };
      }
      const result = await (await getProjectsClient()).getDefaultRepositoriesRoot(host);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    enabled: strategy === 'local' || (!!selectedConnectionId && isRemoteHostReady),
  });
  const defaultPath = defaultRepositoriesRootQuery.data ?? '';

  const githubAccountsQuery = useAccounts('github', isGitHubAccountSummary);
  const gitlabAccountsQuery = useAccounts('gitlab');
  const [repositoryProvider, setRepositoryProvider] = useState<'github' | 'gitlab'>('github');
  const githubAccounts = githubAccountsQuery.data;
  const gitlabAccounts = gitlabAccountsQuery.data;
  const [githubAccountOverride, setGithubAccountOverride] = useState<string | undefined>(undefined);
  const [gitlabAccountOverride, setGitlabAccountOverride] = useState<string | undefined>(undefined);
  const githubAccountSelect = useMemo(
    () => createRequiredProviderAccountSelectState(githubAccountOverride, githubAccounts ?? []),
    [githubAccountOverride, githubAccounts]
  );
  const defaultGitHubAccountSelect = useMemo(
    () => createRequiredProviderAccountSelectState(undefined, githubAccounts ?? []),
    [githubAccounts]
  );
  const selectedGitHubAccountId = githubAccountSelect.selectedAccountId;
  const defaultGitHubAccountId = defaultGitHubAccountSelect.selectedAccountId;
  const gitlabAccountSelect = useMemo(
    () => createRequiredProviderAccountSelectState(gitlabAccountOverride, gitlabAccounts ?? []),
    [gitlabAccountOverride, gitlabAccounts]
  );
  const defaultGitlabAccountSelect = useMemo(
    () => createRequiredProviderAccountSelectState(undefined, gitlabAccounts ?? []),
    [gitlabAccounts]
  );
  const repositoryAccountSelect =
    repositoryProvider === 'github' ? githubAccountSelect : gitlabAccountSelect;
  const defaultRepositoryAccountSelect =
    repositoryProvider === 'github' ? defaultGitHubAccountSelect : defaultGitlabAccountSelect;

  const [pickedPath, setPickedPath] = useState(initialPath);
  const [initializeOverride, setInitializeOverride] = useState<boolean>();
  const [initializationError, setInitializationError] = useState<string>();
  const changeInitialization = (value?: boolean) => {
    setInitializationError(undefined);
    setInitializeOverride(value);
  };
  const createRepositoryState = useCreateRepositoryMode(
    defaultPath,
    repositoryProvider,
    mode === 'create' ? repositoryAccountSelect.selectedAccountId : null
  );
  const cloneState = useCloneMode(defaultPath);
  const shouldCheckPickPathStatus =
    mode === 'pick' &&
    pickedPath.trim().length > 0 &&
    (strategy === 'local' || (!!selectedConnectionId && isRemoteHostReady));
  const pickPathStatusQuery = useQuery({
    queryKey: [
      'projectPathStatus',
      strategy,
      selectedConnectionId,
      remoteHostGeneration,
      pickedPath,
    ],
    queryFn: async () =>
      strategy === 'ssh'
        ? (await getProjectsWireClient()).inspectProjectPath({
            type: 'ssh',
            path: pickedPath,
            connectionId: selectedConnectionId!,
            includeTrackedFiles: true,
          })
        : (await getProjectsWireClient()).inspectProjectPath({
            type: 'local',
            path: pickedPath,
            includeTrackedFiles: true,
          }),
    enabled: shouldCheckPickPathStatus,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const pickPathInspectionError = mode === 'pick' ? pickPathStatusQuery.data?.error : undefined;
  const target = resolvePickTarget(pickedPath, pickPathStatusQuery.data, initializeOverride);
  const projectName = useProjectName(
    {
      pick: basenameFromAnyPath(target.path),
      create: createRepositoryState.repositoryName,
      clone: extractRepoName(cloneState.repositoryUrl),
    }[mode]
  );
  const existingProject = mode === 'pick' ? target.existingProject : undefined;

  const renderUntrustedRepositoryNotice = () => {
    if (pickPathInspectionError?.type !== 'inspect-failed') return undefined;
    const { path, dubiousOwnership } = pickPathInspectionError;
    if (!dubiousOwnership) return undefined;
    const host: ProjectHostParams =
      strategy === 'ssh' && selectedConnectionId
        ? { type: 'ssh', connectionId: selectedConnectionId }
        : { type: 'local' };
    const machineName = availableConnections.find(
      (connection) => connection.id === selectedConnectionId
    )?.name;
    return (
      <UntrustedRepositoryNotice
        dubiousOwnership={dubiousOwnership}
        hostLabel={host.type === 'ssh' ? (machineName ?? 'the remote machine') : 'this computer'}
        confirm={async (confirmation) => (await openConfirmAction(confirmation)).success}
        trust={async () =>
          (await getProjectsWireClient()).trustRepository({
            host,
            path,
            safeDirectory: dubiousOwnership.safeDirectory,
          })
        }
        onTrusted={() => pickPathStatusQuery.refetch()}
      />
    );
  };

  const canSubmit =
    (mode === 'pick'
      ? !!pickPathStatusQuery.data?.isDirectory &&
        !pickPathStatusQuery.isError &&
        !pickPathStatusQuery.isFetching
      : mode === 'create'
        ? createRepositoryState.isValid
        : cloneState.isValid) &&
    (!!existingProject || projectName.effectiveName.length > 0) &&
    isRemoteHostReady &&
    !pickPathInspectionError &&
    (mode !== 'create' ||
      (!(repositoryProvider === 'github' ? githubAccountsQuery : gitlabAccountsQuery).isPending &&
        !!repositoryAccountSelect.selectedAccountId)) &&
    (mode !== 'pick' || !target.initGitRepository || !githubAccountsQuery.isPending) &&
    submitState === 'idle';

  const handleSubmit = async () => {
    if (!canSubmit) return;
    if (existingProject) {
      modal.dismiss();
      navigate(projectViewDef({ projectId: existingProject.id }));
      return;
    }
    setSubmitState('creating');
    modal.setCloseGuard(true);

    const id = crypto.randomUUID();
    const projectType: ProjectType =
      strategy === 'ssh' && selectedConnectionId
        ? { type: 'ssh' as const, connectionId: selectedConnectionId }
        : { type: 'local' as const };

    let data: ProjectCreationModeData;
    switch (mode) {
      case 'pick':
        data = {
          mode: 'pick',
          name: projectName.effectiveName,
          path: target.path,
          initGitRepository: target.initGitRepository,
          githubAccountId: target.initGitRepository
            ? (defaultGitHubAccountId ?? undefined)
            : undefined,
        };
        break;
      case 'create':
        data = {
          mode: 'create',
          name: projectName.effectiveName,
          path: createRepositoryState.path,
          repositoryName: createRepositoryState.repositoryName,
          repositoryOwner: createRepositoryState.repositoryOwner?.value ?? '',
          repositoryVisibility: createRepositoryState.repositoryVisibility,
          repositoryProvider,
          repositoryAccountId: repositoryAccountSelect.selectedAccountId ?? undefined,
          githubAccountId:
            repositoryProvider === 'github' ? (selectedGitHubAccountId ?? undefined) : undefined,
        };
        break;
      case 'clone':
        data = {
          mode: 'clone',
          name: projectName.effectiveName,
          path: cloneState.path,
          repositoryUrl: cloneState.repositoryUrl,
        };
        break;
    }

    const manager = getProjectManagerStore();
    const initializingPick = mode === 'pick' && target.enclosing && target.initGitRepository;
    setInitializationError(undefined);
    try {
      const result = await manager.startProjectCreation(projectType, data, { id });
      if (initializingPick && result.kind === 'creating') {
        const completion = await result.completion;
        if (!completion.success) {
          throw new Error(
            completion.error.type === 'not-repository'
              ? 'The selected folder is not a Git repository.'
              : completion.error.message
          );
        }
      }
      modal.setCloseGuard(false);

      if (result.kind === 'existing') {
        setSubmitState('idle');
        modal.dismiss();
        navigate(projectViewDef({ projectId: result.projectId }));
        return;
      }

      void result.completion
        .then((completion) => {
          if (completion.success) {
            void maybeShowProjectConfigImportPrompt(result.projectId);
            return;
          }
          log.error(completion.error);
        })
        .catch((error) => {
          log.error(error);
        });
      setSubmitState('idle');
      modal.dismiss();
      navigate(projectViewDef({ projectId: result.projectId }));
    } catch (error) {
      log.error(error);
      modal.setCloseGuard(false);
      setSubmitState('idle');
      if (initializingPick) {
        manager.removeUnregisteredProject(id);
        setInitializationError(error instanceof Error ? error.message : String(error));
      } else {
        toast.error('Failed to check project', { description: String(error) });
      }
    }
  };

  return (
    <ModalLayout
      header={
        <Dialog.Header showCloseButton={submitState === 'idle'}>
          <Dialog.Title>Add Project</Dialog.Title>
        </Dialog.Header>
      }
      footer={
        <Dialog.Footer>
          <ConfirmButton
            variant="primary"
            type="button"
            onClick={() => void handleSubmit()}
            disabled={!canSubmit}
          >
            {existingProject
              ? 'Go to project'
              : submitState === 'creating'
                ? 'Creating...'
                : 'Create'}
          </ConfirmButton>
        </Dialog.Footer>
      }
    >
      <Dialog.Body className="gap-4">
        {/* Initial-focus target: keeps the modal from auto-focusing the first input. */}
        <div
          data-autofocus
          tabIndex={-1}
          inert={submitState === 'creating'}
          className="flex flex-col gap-4 outline-none"
        >
          <div className="flex items-center gap-2">
            <Input
              bare
              autoFocus
              value={projectName.name}
              placeholder={projectName.placeholder}
              className="min-w-0 flex-1 px-0 text-lg!"
              onChange={(e) => projectName.handleNameChange(e.target.value)}
            />
            <LocationSelector
              strategy={strategy}
              connectionId={selectedConnectionId}
              machines={availableConnections}
              getMachineStatusKind={(machineId) =>
                machineId
                  ? deriveConnectionMachineStatusKind(getMachinesStore().stateFor(machineId))
                  : 'idle'
              }
              onSelectLocal={() => {
                changeInitialization();
                setStrategy('local');
                setObservedAvailability(null);
              }}
              onSelectMachine={(nextConnectionId) => {
                changeInitialization();
                setStrategy('ssh');
                setConnectionId(nextConnectionId);
              }}
              onManageMachines={() => {
                modal.dismiss();
                navigate(settingsViewDef({ tab: 'connections' }));
              }}
            />
          </div>
          <div className="flex w-full gap-2">
            <ModeCard
              mode="pick"
              selected={mode === 'pick'}
              icon={<FolderOpenIcon className="size-3" />}
              label="Pick Directory"
              onSelect={setMode}
            />
            <ModeCard
              mode="create"
              selected={mode === 'create'}
              icon={<PlusIcon className="size-3" />}
              label="Create Repository"
              onSelect={setMode}
            />
            <ModeCard
              mode="clone"
              selected={mode === 'clone'}
              icon={<DownloadIcon className="size-2" />}
              label="Clone Repository"
              onSelect={setMode}
            />
          </div>
          {strategy === 'ssh' && selectedConnectionId && (
            <RemoteHostAvailabilityWatcher
              key={selectedConnectionId}
              connectionId={selectedConnectionId}
              onStateChange={(state) =>
                setObservedAvailability({ connectionId: selectedConnectionId, state })
              }
            />
          )}
          {mode === 'pick' && (
            <PickExistingPanel
              strategy={strategy}
              connectionId={selectedConnectionId}
              onPick={(path) => {
                setPickedPath(path);
                changeInitialization();
              }}
              target={target}
              onInitializeChange={changeInitialization}
              initializationError={initializationError}
              getProjectsClient={getProjectsClient}
              inspectionError={
                pickPathInspectionError?.message ?? pickPathStatusQuery.error?.message
              }
              untrustedRepositoryNotice={renderUntrustedRepositoryNotice()}
            />
          )}
          {mode === 'create' && (
            <CreateRepositoryPanel
              strategy={strategy}
              connectionId={selectedConnectionId}
              state={createRepositoryState}
              getProjectsClient={getProjectsClient}
              accounts={repositoryAccountSelect.accounts}
              selectedAccount={repositoryAccountSelect.selectedAccount}
              defaultAccount={defaultRepositoryAccountSelect.selectedAccount}
              onAccountChange={
                repositoryProvider === 'github'
                  ? setGithubAccountOverride
                  : setGitlabAccountOverride
              }
              provider={repositoryProvider}
              onProviderChange={setRepositoryProvider}
              onConnectProvider={() =>
                void openIntegrationSetup({ integration: repositoryProvider })
              }
              ensureDefaultRoot={
                defaultRepositoriesRootQuery.data !== undefined &&
                createRepositoryState.path === defaultRepositoriesRootQuery.data
              }
            />
          )}
          {mode === 'clone' && (
            <ClonePanel
              strategy={strategy}
              connectionId={selectedConnectionId}
              state={cloneState}
              getProjectsClient={getProjectsClient}
              ensureDefaultRoot={
                defaultRepositoriesRootQuery.data !== undefined &&
                cloneState.path === defaultRepositoriesRootQuery.data
              }
            />
          )}
          {strategy === 'ssh' && selectedConnectionId && remoteHostState && !isRemoteHostReady && (
            <p role="status" className="text-xs text-foreground-muted">
              {remoteHostState.kind === 'preparing'
                ? 'Connecting to the machine. Click Choose to see progress.'
                : 'Click Choose in the directory field to connect the machine before creating the project.'}
            </p>
          )}
        </div>
      </Dialog.Body>
    </ModalLayout>
  );
});

export const addProjectModal = defineModal<void>()({
  id: 'addProjectModal',
  component: AddProjectModal,
});

function RemoteHostAvailabilityWatcher({
  connectionId,
  onStateChange,
}: {
  connectionId: string;
  onStateChange: (state: HostAvailabilityState | undefined) => void;
}) {
  const availability = useRemoteModelState(
    hostsContract.availability,
    getHostAvailabilityRemote,
    { host: hostRef('remote', connectionId) },
    'state'
  );
  const state = availability.status === 'live' ? availability.value : undefined;
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;

  useEffect(() => {
    onStateChangeRef.current(state);
  }, [state]);

  return null;
}

function ModeCard({
  mode,
  selected,
  icon,
  label,
  onSelect,
}: {
  mode: Mode;
  selected: boolean;
  icon: ReactNode;
  label: string;
  onSelect: (mode: Mode) => void;
}) {
  return (
    <SelectableCard
      padding="2"
      borderRadius="md"
      className="flex-1"
      selected={selected}
      onClick={() => onSelect(mode)}
    >
      <span className="flex w-full items-center justify-center gap-2">
        {icon}
        <span className="text-xs">{label}</span>
      </span>
    </SelectableCard>
  );
}

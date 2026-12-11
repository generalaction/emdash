import { join } from 'node:path';
import {
  hostRef,
  isLocalHostRef,
  LOCAL_HOST_REF,
  type HostRef,
} from '@emdash/core/primitives/host/api';
import { encodeResourceUri } from '@emdash/core/primitives/path/api';
import { integrationPluginRegistry } from '@emdash/plugins/integrations';
import { pullRequestsPluginRegistry } from '@emdash/plugins/pull-requests';
import { repositoryPluginRegistry } from '@emdash/plugins/repository';
import { runWithTimeout } from '@emdash/shared/scheduling';
import { peek } from '@emdash/wire/state';
import { app, powerMonitor } from 'electron';
import { AccountAuthServerClient } from '@core/features/account/node/services/account-auth-server-client';
import { AccountOAuthClient } from '@core/features/account/node/services/account-oauth-client';
import type { AccountKVSchema } from '@core/features/account/node/services/account-session-store';
import { AccountCredentialStore } from '@core/features/account/node/services/credential-store';
import { createEmdashAccountService } from '@core/features/account/node/services/emdash-account-service';
import { ProviderTokenDispatcher } from '@core/features/account/node/services/provider-token-dispatcher';
import { getPluginMetadata } from '@core/features/agents/api/node/plugin-registry';
import { AutomationsService } from '@core/features/automations/api/node/automations-service';
import { buildAutomationDeployment } from '@core/features/automations/node/deployment-builder';
import { getProviderSettingsService } from '@core/features/conversations/node/provider-settings-service';
import { createConversationDeletionSweepKind } from '@core/features/conversations/node/sweep/conversation-deletion-sweep';
import { ConversationBackfillService } from '@core/features/conversations/node/sync/conversation-backfill';
import { ConversationSyncService } from '@core/features/conversations/node/sync/conversation-sync-service';
import { TuiConversationProvider } from '@core/features/conversations/node/tui-conversation-provider';
import {
  createGitCredentialsService,
  type GitCredentialsService,
} from '@core/features/github/api/node/services/git-credentials-service';
import { createGitHubCredentialReader } from '@core/features/github/api/node/services/github-credentials';
import { GitHubCliAccountImportService } from '@core/features/github/node/accounts/github-cli-account-import';
import { GitHubLegacyTokenImportStep } from '@core/features/github/node/accounts/github-legacy-token-import-step';
import { bindGitCredentialChannels } from '@core/features/github/node/services/git-credential-channels-controller';
import { GitCredentialServer } from '@core/features/github/node/services/git-credential-server';
import { githubIdentityClient } from '@core/features/github/node/services/github-identity-client';
import { LegacyGitHubTokenMigrationStore } from '@core/features/github/node/services/legacy-github-token-migration-store';
import { clearOctokitCache } from '@core/features/github/node/services/octokit-cache';
import { createGitHubRepositoryService } from '@core/features/github/node/services/repo-service';
import { createIntegrationCredentialReader } from '@core/features/integrations/api/node/integration-credential-reader';
import { createProjectIntegrationAccountResolver } from '@core/features/integrations/api/node/project-integration-account-resolver';
import { integrationsEvents } from '@core/features/integrations/node/event-host';
import { IntegrationAccountStore } from '@core/features/integrations/node/integration-account-store';
import { setIntegrationAccountStore } from '@core/features/integrations/node/integration-account-store-instance';
import {
  IntegrationConnectionService,
  setIntegrationConnectionService,
} from '@core/features/integrations/node/integration-connection-service';
import {
  IntegrationDeviceFlowService,
  setIntegrationDeviceFlowService,
} from '@core/features/integrations/node/integration-device-flow-service';
import {
  createEmdashOAuthRenewer,
  EMDASH_OAUTH_CREDENTIAL_SOURCE,
  IntegrationOAuthTokens,
} from '@core/features/integrations/node/integration-oauth-tokens';
import { migrateGitHubJsonCredentials } from '@core/features/integrations/node/migrations/github-json-credentials';
import { LegacyIntegrationAccountsMigration } from '@core/features/integrations/node/migrations/legacy-integration-accounts';
import { createIssueProviderRegistry } from '@core/features/issues/node/registry';
import {
  createPromptLibraryService,
  type PromptLibraryKV,
} from '@core/features/library/node/prompt-library-service';
import { LocalSettingsSync } from '@core/features/machines/node/local-settings-sync';
import {
  createEmdashMcpServer,
  type EmdashMcpServerHandle,
} from '@core/features/mcp/node/server/create-mcp-server';
import { previewServerService } from '@core/features/preview-servers/api/node/preview-server-service-instance';
import { PreviewServerAccessService } from '@core/features/preview-servers/node/preview-server-access-service';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import {
  loadStoredGitSettings,
  loadStoredIntegrationAccounts,
} from '@core/features/projects/api/node/settings/effective-settings';
import { ProjectSettingsService } from '@core/features/projects/api/node/settings/project-settings-service';
import type { ProjectDeletionDependencies } from '@core/features/projects/node/operations/deleteProject';
import {
  getProjectById,
  getProjectByPath,
} from '@core/features/projects/node/operations/getProjects';
import { createProjectAttachmentAdapter } from '@core/features/projects/node/project-attachment-adapter';
import { createProjectAttachmentManager } from '@core/features/projects/node/project-attachment-manager';
import { migrateAppWorktreeRootToLocalHostDefault } from '@core/features/projects/node/settings/migrations/app-worktree-root';
import {
  pullRequestRepositoryUrls,
  resolvePullRequestAccount,
  resolvePullRequestIntegration,
} from '@core/features/repository/api/node/pull-request-routing';
import { repositoryRouter } from '@core/features/repository/api/node/repository-router';
import { createGitLabRepositoryService } from '@core/features/repository/node/gitlab-repository-service';
import { createSearchService } from '@core/features/search/node/search-service';
import { TaskService } from '@core/features/tasks/api/node/task-service';
import type { TaskSessionCleanup } from '@core/features/tasks/api/node/task-session-cleanup';
import { TaskSessionLaunchContextResolver } from '@core/features/tasks/api/node/task-session-launch-context';
import { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';
import { installAutomationTelemetry } from '@core/features/telemetry/node/automation-telemetry';
import { installTaskTelemetry } from '@core/features/telemetry/node/task-telemetry';
import { createUsageOverview } from '@core/features/usage/node/usage-overview';
import { desktopHostEvents } from '@core/features/workbench/node/event-host';
import {
  createWorkspaceLifecycleParticipants,
  deactivateWorkspaceParticipants,
} from '@core/features/workspaces/api/node/lifecycle-participants';
import { WorkspacePlacementResolver } from '@core/features/workspaces/api/node/placement/workspace-placement-resolver';
import { resolveProjectWorkspaceTarget } from '@core/features/workspaces/api/node/project-workspace-target';
import { WorkspaceCreations } from '@core/features/workspaces/api/node/registry-verbs';
import { acquireWorkspaceRuntime } from '@core/features/workspaces/api/node/runtime-access';
import type { TaskProviderOpts } from '@core/features/workspaces/api/node/workspace-factory';
import { createWorkspaceDeletionSweepKind } from '@core/features/workspaces/node/sweep/workspace-deletion-sweep';
import { WorkspaceRegistryBackfillService } from '@core/features/workspaces/node/sync/workspace-registry-backfill';
import { WorkspaceRegistrySyncService } from '@core/features/workspaces/node/sync/workspace-registry-sync-service';
import { startPeriodicSweep } from '@core/primitives/periodic-sweep/node/periodic-sweep';
import { DEFAULT_AGENT_GIT_CREDENTIALS } from '@core/primitives/project-settings/api';
import type { HostReachabilityProbe } from '@core/primitives/ssh/api';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import { createNotificationService } from '@core/services/notifications/node';
import { LegacyAccountImports } from '@core/services/provider-accounts/node/migrations/legacy-account-imports';
import { listProviderAccountSummaries } from '@core/services/provider-accounts/node/provider-account-service';
import {
  ProviderAccountService,
  setProviderAccountService,
} from '@core/services/provider-accounts/node/provider-account-service';
import {
  projectHostReadiness,
  projectMayUseProvider,
  PullRequestsRegistration,
} from '@core/services/pull-requests/node/pull-requests-registration';
import {
  bindPullRequestIntegrationResolver,
  bindPullRequestSyncIdentityResolver,
} from '@core/services/pull-requests/node/sync-identity';
import { ReconcileSweepService } from '@core/services/reconcile-sweep/node/reconcile-sweep-service';
import {
  createReconcileSweepTriggers,
  installReconcileSweepTriggers,
} from '@core/services/reconcile-sweep/node/reconcile-sweep-triggers';
import type { AppSettingsKey } from '@core/services/settings/api';
import {
  createProviderOverrideSettings,
  readMcpProviderEnvs,
} from '@core/services/settings/node/provider-settings-service';
import { createHostReachabilityProbe } from '@core/services/ssh/node/host-reachability';
import { agentStatusService } from '@main/core/agent-status/agent-status-service';
import { appService } from '@main/core/app/service';
import {
  createFileSearchRuntime,
  searchFileSearchRoot,
} from '@main/core/file-search/runtime-client';
import { GitRepositoryFetchService } from '@main/core/git/repository/fetch-service';
import { GitRepositoryService } from '@main/core/git/repository/service';
import { providerAccountRegistry } from '@main/core/provider-accounts/provider-account-registry-instance';
import { ensureAbsoluteDir } from '@main/core/runtime/files-helpers';
import {
  killLifecycleAcpSessions,
  killLifecycleTerminalSessions,
  resolveLifecycleSessionTargets,
  type SessionCleanupDependencies,
} from '@main/core/runtime/operations/session-cleanup';
import { sweepSessionHygiene } from '@main/core/runtime/operations/session-hygiene';
import { createDesktopSessionIntentStores } from '@main/core/runtime/session-intent-stores';
import { executeOAuthFlow } from '@main/core/shared/oauth-flow';
import { getTerminalColorEnv } from '@main/core/terminal-shell/color-env';
import { runLocalCommand } from '@main/core/utils/exec';
import { cleanupLegacyOperationsDatabases } from '@main/db/legacy-operations-cleanup';
import type { DesktopRuntimes } from '@main/gateway/desktop-runtimes';
import { createDesktopWorkspaceRuntimeAcquirer } from '@main/gateway/workspace-runtime';
import { setBrowserCorsRelaxationSettings } from '@main/host/browser/browser-profile-session';
import { browserWebContentsRegistry } from '@main/host/browser/browser-webcontents-registry';
import { HostAttachmentRegistry } from '@main/host/host-attachment-registry';
import { createSystemNotificationSink } from '@main/host/notifications/system-notification-sink';
import { encryptedAppSecretsStore } from '@main/host/secrets/encrypted-app-secrets-store';
import { toPlaintextSecretStore } from '@main/host/secrets/plaintext-secret-store';
import { setTrayVisible } from '@main/host/tray';
import { installUpdateNotifications } from '@main/host/updates/update-notifications';
import { applyNativeTheme, isAppFocused } from '@main/host/window';
import { log } from '@main/lib/logger';
import { telemetryService } from '@main/lib/telemetry';
import { appScope } from '../../core/app-scope';
import { step } from '../../core/phase';
import { setCoreServiceInstances } from '../../core/service-instances';
import { createConfirmDataLoss } from '../mcp-confirm-data-loss';
import { createStartInitialConversation } from '../mcp-initial-conversation';
import { wireAccountTelemetry } from '../wiring';
import type { DatabaseBundle } from './database';
import type { InfrastructureBundle } from './infrastructure';

export type ServicesBundle = {
  readonly account: ReturnType<typeof createEmdashAccountService>;
  readonly automations: AutomationsService;
  readonly github: {
    cliImport: GitHubCliAccountImportService;
    legacyTokenImport: GitHubLegacyTokenImportStep;
    repositories: ReturnType<typeof createGitHubRepositoryService>;
  };
  readonly gitlabRepositories: ReturnType<typeof createGitLabRepositoryService>;
  readonly gitCredentials: GitCredentialsService;
  readonly issueProviders: ReturnType<typeof createIssueProviderRegistry>;
  readonly hostIsReachable: HostReachabilityProbe;
  readonly hostAttachments: HostAttachmentRegistry;
  readonly notifications: ReturnType<typeof createNotificationService>;
  readonly previewServerAccess: PreviewServerAccessService;
  readonly promptLibrary: ReturnType<typeof createPromptLibraryService>;
  readonly projectDeletion: ProjectDeletionDependencies;
  readonly projects: ProjectAttachmentManager;
  readonly projectSettings: ProjectSettingsService;
  readonly providerSettings: ReturnType<typeof createProviderOverrideSettings>;
  readonly pullRequestsRegistration: PullRequestsRegistration;
  readonly search: ReturnType<typeof createSearchService>;
  readonly sessionLaunchContexts: TaskSessionLaunchContextResolver;
  readonly taskService: TaskService;
  readonly taskSessions: TaskSessionManager;
  readonly usage: ReturnType<typeof createUsageOverview>;
  readonly workspacePlacement: WorkspacePlacementResolver;
  readonly conversationSync: ConversationSyncService;
  readonly reconcileSweep: ReconcileSweepService;
  readonly mcpServer: EmdashMcpServerHandle;
};

export async function bootServices(
  database: DatabaseBundle,
  infrastructure: InfrastructureBundle,
  desktopRuntimes: DesktopRuntimes
): Promise<ServicesBundle> {
  const { appSettings: appSettingsService, db, sqlite, workspaceIdentity } = database;
  const { clients, broker: runtimes } = desktopRuntimes;
  const usage = createUsageOverview({
    scope: appScope,
    runtimes,
    machines: infrastructure.ssh.machines,
    hosts: infrastructure.hosts,
    hostAvailability: desktopRuntimes.hostAvailability,
  });
  const getMementosRuntimeClient = async () => clients.mementos;
  const getPullRequestsRuntimeClient = async () => clients.pullRequests;
  const getTerminalsRuntimeClient = async () => clients.terminals;
  const getTuiAgentsRuntimeClient = async () => clients.tuiAgents;
  previewServerService.attachSshRuntime({
    getConnectionState: (connectionId) =>
      infrastructure.ssh.manager.getConnectionState(connectionId),
    getSshProxy: async (connectionId) => {
      await infrastructure.ssh.ssh.ensureConnected(connectionId);
      const proxy = infrastructure.ssh.manager.getProxy(connectionId);
      if (!proxy) throw new Error(`SSH connection ${connectionId} is not available`);
      return proxy;
    },
    inspectRemotePort: async (connectionId, remotePort) => {
      // Advisory only: rejections here mean "no hint" to the tunnel, which
      // then keeps its blind dual-family dial. The usability guard keeps the
      // probe from triggering workspace-server provisioning as a side effect.
      if (peek(infrastructure.hosts.availability(connectionId)).kind !== 'ready') {
        throw new Error(`No usable workspace server for SSH connection ${connectionId}`);
      }
      const host = infrastructure.hosts.get(hostRef('remote', connectionId));
      if (!host) throw new Error(`Host '${connectionId}' is not managed`);
      const connection = await host.runtime.client();
      const inspected = await runWithTimeout(
        () => connection.client.portForwards.inspect({ port: remotePort }),
        { timeoutMs: 2_000 }
      );
      if (!inspected.success) throw new Error(inspected.error.message);
      return inspected.data;
    },
  });
  const handleSshConnectionEvent = (
    event: Parameters<typeof previewServerService.handleSshConnectionEvent>[0]
  ) => {
    previewServerService.handleSshConnectionEvent(event);
  };
  infrastructure.ssh.manager.on('connection-event', handleSshConnectionEvent);
  appScope.add(() => {
    infrastructure.ssh.manager.off('connection-event', handleSshConnectionEvent);
  });
  const fileSearchRuntime = createFileSearchRuntime(runtimes, {
    getSearchExclusions: async () => (await appSettingsService.get('files')).searchExclude,
    hostReadiness: {
      ready: (host) => peek(desktopRuntimes.hostAvailability.state(host)).kind === 'ready',
      onReady: (listener) =>
        infrastructure.hosts.onReady((connectionId) => listener(hostRef('remote', connectionId))),
    },
  });
  const handleFileSearchSettingsChanged = (key: AppSettingsKey) => {
    if (key === 'files') void fileSearchRuntime.refreshExclusions();
  };
  appSettingsService.on('app-settings:changed', handleFileSearchSettingsChanged);
  appScope.add(() => {
    appSettingsService.off('app-settings:changed', handleFileSearchSettingsChanged);
  });
  const providerOverrideSettings = createProviderOverrideSettings(db);
  const workspacePlacement = new WorkspacePlacementResolver({
    broker: runtimes,
    getSettings: () => appSettingsService,
    findProjectByPath: (host, projectPath) => getProjectByPath(db, host, projectPath),
    // Placement is record-only and must not depend on Host attachment.
    getStoredProjectWorktreeRoot: async (projectId) => {
      const stored = await loadStoredGitSettings(db, projectId);
      return stored.worktreeRoot;
    },
  });
  const lifecycleParticipants = createWorkspaceLifecycleParticipants({
    acquireFileSearchRoot: fileSearchRuntime.acquireRoot,
    releaseFileSearchRoot: fileSearchRuntime.releaseRoot,
    stopPreviewServers: (projectId, workspaceId) =>
      previewServerService.stopForWorkspace(projectId, workspaceId),
  });
  const taskSessionManager = new TaskSessionManager({
    db,
    runtimes,
    workspaceIdentity,
    deactivateWorkspaceParticipants: (identity) =>
      deactivateWorkspaceParticipants(lifecycleParticipants, identity),
  });
  const tuiConversationDependencies = {
    db,
    getProviderConfig: (providerId: string) => providerOverrideSettings.getItem(providerId),
    getTaskSettings: () => appSettingsService.get('tasks'),
    getTerminalColorEnv,
    // Late-bound: the git-credentials service is constructed further down in
    // this phase; sessions only call this after boot completes.
    resolveSessionGitCredentials: (params: {
      sessionId: string;
      projectId: string;
      host: HostRef;
    }) => gitCredentials.resolveSessionSpec(params),
  };
  const projectAttachmentAdapter = createProjectAttachmentAdapter({
    db,
    taskSessions: taskSessionManager,
    createGitRepository: (client, repository, resolveEffectiveSettings) =>
      new GitRepositoryService(client, repository, resolveEffectiveSettings),
    createGitRepositoryFetch: (client, repository, getBaseRemote) =>
      new GitRepositoryFetchService(client, repository, getBaseRemote),
    ensureAbsoluteDir: (client, rootPath, absolutePath, options) =>
      ensureAbsoluteDir(async () => client, rootPath, absolutePath, options),
    runtimes,
    getProjectDefaults: async () => ({
      tmuxByDefault: (await appSettingsService.get('project')).tmuxByDefault,
    }),
    migrateAppWorktreeRoot: async () => {
      const local = await runtimes.client(LOCAL_HOST_REF);
      if (!local.success) throw new Error('local host runtime unavailable');
      const hostSettings = local.data.hostSettings;
      await migrateAppWorktreeRootToLocalHostDefault({
        getAppDefaultWorktreeDirectoryOverride: async () => {
          const { overrides } = await appSettingsService.getWithMeta('localProject');
          return Object.hasOwn(overrides, 'defaultWorktreeDirectory')
            ? overrides.defaultWorktreeDirectory
            : undefined;
        },
        clearAppDefaultWorktreeDirectory: () =>
          appSettingsService.resetField('localProject', 'defaultWorktreeDirectory'),
        localHostSettings: {
          getWorktreeRoot: async () => {
            const state = await hostSettings.get();
            return state.success
              ? { success: true, worktreeRoot: state.data.settings.worktreeRoot }
              : { success: false };
          },
          setWorktreeRoot: async (worktreeRoot) => {
            const result = await hostSettings.update({ worktreeRoot });
            return { success: result.success };
          },
        },
      });
    },
  });
  const projectManager = createProjectAttachmentManager({
    scope: appScope,
    availability: desktopRuntimes.hostAvailability,
    adapter: projectAttachmentAdapter,
  });
  const sessionLaunchContexts = new TaskSessionLaunchContextResolver({
    db,
    projects: projectManager,
    runtimes,
    workspaceIdentity,
  });
  const previewServerAccess = new PreviewServerAccessService({
    projects: projectManager,
    previewServers: previewServerService,
  });
  appScope.add(
    projectEvents.on('project:deleted', (projectId) => {
      previewServerAccess.forgetProject(projectId);
    })
  );
  const workspaceRegistryBackfill = new WorkspaceRegistryBackfillService({
    db,
    runtimes,
    onError: (context, error) => log.warn(context, { error }),
  });
  const projectSettingsService = new ProjectSettingsService({
    db,
    projects: projectManager,
    workspaceIdentity,
    isRegistryBackfilled: (host) => workspaceRegistryBackfill.isComplete(host),
  });
  const createConversationProvider = (options: TaskProviderOpts) =>
    new TuiConversationProvider(
      {
        projectId: options.projectId,
        taskId: options.taskId,
        taskPath: options.taskPath,
        host: options.host,
        tuiAgents: options.tuiAgents,
        launchContextSource: options.launchContextSource,
      },
      tuiConversationDependencies
    );
  const workspaceCreations = new WorkspaceCreations();
  const sessionCleanupDependencies: SessionCleanupDependencies = {
    getAcpRuntimeClient: async () => clients.acp,
    getProjectTerminals: (projectId: string) => {
      const attached = projectManager.requireAttached(projectId);
      return attached.success ? attached.data.terminals : undefined;
    },
    getTerminalsRuntimeClient,
    getTuiAgentsRuntimeClient,
  };
  const lifecycleSessions: TaskSessionCleanup = {
    resolve: (database, scope, context) =>
      resolveLifecycleSessionTargets(sessionCleanupDependencies, database, scope, context),
    killAcp: (database, scope, targets) =>
      killLifecycleAcpSessions(sessionCleanupDependencies, database, scope, targets),
    killTerminals: (database, scope, context, targets) =>
      killLifecycleTerminalSessions(sessionCleanupDependencies, database, scope, context, targets),
  };
  // Legacy consumers still read raw SSH reachability. Task/workspace mutations use
  // ProjectAttachmentManager.requireAttached instead.
  const hostIsReachable = createHostReachabilityProbe(infrastructure.ssh.manager);
  const taskService = new TaskService({
    db,
    projects: projectManager,
    sessions: taskSessionManager,
    workspacePlacement,
    runtimes,
    lifecycleParticipants,
    sessionLaunchContexts,
    createConversationProvider,
    workspaceIdentity,
    creations: workspaceCreations,
    // Plain task deletion (spec §3): no kernel submit; the host-artifact half rides
    // the workspace removal verbs and the reconcile-sweep tombstones.
    deletion: {
      db,
      runtimes,
      sessionCleanup: lifecycleSessions,
      getMementosRuntimeClient,
      telemetry: telemetryService,
      evictFileSearchRoot: fileSearchRuntime.evictRoot,
      forgetEditorBuffers: (path, host) =>
        database.editorBuffer.clearBuffersUnder(encodeResourceUri({ host, path })),
    },
  });
  const searchService = createSearchService({
    db,
    sqlite,
    acquireWorkspaceRuntime: (workspaceId) =>
      acquireWorkspaceRuntime(runtimes, workspaceIdentity, workspaceId),
    searchFileSearchRoot,
    getSearchExclusions: async () => (await appSettingsService.get('files')).searchExclude,
    tasks: taskService,
  });
  searchService.initialize();
  const automationRuntime = {
    runtimes,
    getProjectById: (projectId: string) => getProjectById(db, projectId),
  };
  const automationsService = new AutomationsService({
    db,
    runtime: automationRuntime,
    buildDeployment: (automation) =>
      buildAutomationDeployment(
        {
          db,
          getProjectById: (projectId) => getProjectById(db, projectId),
          getRepoFacts: async (project) => {
            const attached = projectManager.requireAttached(project.id);
            return attached.success ? attached.data.repoFacts.get() : null;
          },
          resolveProjectWorkspace: (project, workspaceId) =>
            resolveProjectWorkspaceTarget(db, project, workspaceId),
          resolveWorktreePool: (project) => workspacePlacement.resolveWorktreePool(project),
        },
        automation
      ),
  });
  installAutomationTelemetry(telemetryService, automationsService);
  installTaskTelemetry(telemetryService, taskService, taskSessionManager);

  // Unmigrated string-typed consumers get the documented plaintext view over
  // the Secret-typed secrets store (see toPlaintextSecretStore).
  const plaintextSecrets = toPlaintextSecretStore(encryptedAppSecretsStore);
  const promptLibraryService = createPromptLibraryService({
    db,
    keyValueStore: new AppDbKeyValueStore<PromptLibraryKV>(db, 'prompt-library', log),
  });
  const notificationService = createNotificationService({
    db,
    settings: appSettingsService,
    isAppFocused,
    onAgentEvent: (handler) => agentStatusService.on('agent:event', handler),
    resolveProviderName: (providerId) => {
      try {
        return getPluginMetadata(providerId).name;
      } catch {
        return providerId;
      }
    },
    logger: log,
    createSystemSink: createSystemNotificationSink,
  });
  const legacyAccountImports = new LegacyAccountImports(db, plaintextSecrets, log);
  const legacyIntegrationAccounts = new LegacyIntegrationAccountsMigration(
    db,
    providerAccountRegistry,
    plaintextSecrets,
    legacyAccountImports
  );
  await migrateGitHubJsonCredentials(providerAccountRegistry);
  const integrationAccountStore = new IntegrationAccountStore(
    providerAccountRegistry,
    (id) => legacyIntegrationAccounts.run(id),
    Date.now,
    (id) => legacyIntegrationAccounts.discard(id)
  );
  setIntegrationAccountStore(integrationAccountStore);
  const onIntegrationAccountsChanged = (providerId: string) => {
    integrationsEvents.emit(undefined, { type: 'accounts-changed', providerId });
  };
  const integrationConnections = new IntegrationConnectionService(
    providerAccountRegistry,
    integrationAccountStore,
    telemetryService,
    log,
    onIntegrationAccountsChanged
  );
  setIntegrationConnectionService(integrationConnections);
  const accountService = createEmdashAccountService({
    authServerClient: new AccountAuthServerClient(),
    credentials: new AccountCredentialStore(plaintextSecrets, log),
    keyValueStore: new AppDbKeyValueStore<AccountKVSchema>(db, 'account', log),
    oauthClient: new AccountOAuthClient(executeOAuthFlow),
    providerTokenDispatcher: new ProviderTokenDispatcher(
      new IntegrationOAuthTokens(integrationConnections, log)
    ),
  });
  integrationAccountStore.setRenewer(
    EMDASH_OAUTH_CREDENTIAL_SOURCE,
    createEmdashOAuthRenewer((provider, providerAccountId) =>
      accountService.renewProviderToken(provider, providerAccountId)
    )
  );
  // A renewal that failed under one Emdash account (e.g. "not linked") says
  // nothing about the next one, so retry after every sign-in or sign-out.
  const forgetEmdashRenewalFailures = () =>
    integrationAccountStore.forgetRenewalFailures(EMDASH_OAUTH_CREDENTIAL_SOURCE);
  accountService.on('accountChanged', forgetEmdashRenewalFailures);
  accountService.on('accountCleared', forgetEmdashRenewalFailures);
  const integrationDeviceFlow = new IntegrationDeviceFlowService({
    connections: integrationConnections,
    logger: log,
  });
  setIntegrationDeviceFlowService(integrationDeviceFlow);
  appScope.add(() => integrationDeviceFlow.dispose());
  const providerAccounts = new ProviderAccountService(providerAccountRegistry, {
    prepare: (providerId) => legacyIntegrationAccounts.run(providerId),
    onAccountsChanged: onIntegrationAccountsChanged,
    onRemoved: (account) => {
      if (account.providerId === 'github') clearOctokitCache(account.meta?.host, account.accountId);
      telemetryService.capture('integration_disconnected', { provider: account.providerId });
    },
  });
  setProviderAccountService(providerAccounts);
  const legacyGitHubTokens = new LegacyGitHubTokenMigrationStore(db, plaintextSecrets);
  const githubCliImporter = new GitHubCliAccountImportService(
    integrationConnections,
    runLocalCommand,
    githubIdentityClient
  );
  const readGitHubCredentials = createGitHubCredentialReader(
    integrationAccountStore,
    providerAccountRegistry
  );
  const resolveProjectIntegrationAccount = createProjectIntegrationAccountResolver({
    getStoredIntegrationAccounts: (projectId) => loadStoredIntegrationAccounts(db, projectId),
    listAccounts: (providerId) => providerAccounts.listAccounts(providerId),
    getProjectRepositoryContext: async (projectId) => {
      const project = await getProjectById(db, projectId);
      if (!project) throw new Error(`Project ${projectId} does not exist.`);
      const attached = projectManager.requireAttached(projectId);
      const [storedGitSettings, repoFacts] = await Promise.all([
        loadStoredGitSettings(db, projectId),
        attached.success ? attached.data.repoFacts.get() : null,
      ]);
      return { storedGitSettings, repoFacts };
    },
  });
  // Emdash git credential helper (spec: github-git-settings §4): loopback
  // server holding tokens desktop-side plus the policy seam consumed by the
  // terminals/source-control controllers and TUI sessions.
  const gitCredentialServer = new GitCredentialServer({
    resolveProjectIntegrationAccount,
    listAccounts: (providerId = 'github') =>
      listProviderAccountSummaries(providerAccountRegistry, providerId),
    readCredentials: readGitHubCredentials,
    readIntegrationCredentials: createIntegrationCredentialReader(
      integrationAccountStore,
      providerAccountRegistry
    ),
    reportRejectedCredentials: (integrationId, accountId, credentials) =>
      integrationAccountStore.reportRejected(integrationId, accountId, credentials),
    logger: log,
  });
  bindGitCredentialChannels(gitCredentialServer);
  appScope.add(() => {
    gitCredentialServer.stop();
  });
  const gitCredentials = createGitCredentialsService({
    getAgentGitCredentialsSetting: async (projectId) => {
      const settings = await loadStoredGitSettings(db, projectId);
      return settings.agentGitCredentials ?? DEFAULT_AGENT_GIT_CREDENTIALS;
    },
    resolveProjectIntegrationAccount,
    listAccounts: (providerId = 'github') =>
      listProviderAccountSummaries(providerAccountRegistry, providerId),
    channels: gitCredentialServer,
    logger: log,
  });
  const issueProviders = createIssueProviderRegistry({ resolveProjectIntegrationAccount });
  const pullRequestsRegistration = new PullRequestsRegistration({
    getClient: getPullRequestsRuntimeClient,
    onResume: (handler) => {
      powerMonitor.on('resume', handler);
      return () => {
        powerMonitor.off('resume', handler);
      };
    },
    onWorkerReady: (handler) =>
      desktopRuntimes.workers.pullRequests.onStateChanged((state) => {
        if (state.kind === 'ready') handler();
      }),
    onProjectOpened: (handler) => projectManager.on('projectOpened', handler),
    onProjectClosed: (handler) => projectManager.on('projectClosed', handler),
    onAccountsChanged: (handler) =>
      integrationsEvents.resolve(undefined).subscribe(({ delta }) => {
        const event = integrationsEvents.def.eventSchema.safeParse(
          (delta as { event?: unknown })?.event
        );
        if (event.success && repositoryPluginRegistry.get(event.data.providerId)) {
          handler(event.data.providerId);
        }
      }),
    projectUsesProvider: (projectId, providerId) =>
      projectMayUseProvider(
        {
          requireAttached: (id) => {
            const attached = projectManager.requireAttached(id);
            if (!attached.success) return attached;
            return {
              success: true,
              data: {
                hasRepository: attached.data.hasRepository,
                host: attached.data.host,
                getRemoteUrls: async () =>
                  (
                    await attached.data.git.repository.model
                      .state(attached.data.repository, 'remotes')
                      .snapshot()
                  ).data.remotes.map((remote) => remote.url),
              },
            };
          },
          isRemoteHostReady: (host) =>
            peek(desktopRuntimes.hostAvailability.state(host as HostRef)).kind === 'ready',
          getProviderKnownHosts: (id) =>
            repositoryPluginRegistry.get(id)?.capabilities.repository.knownHosts,
          getOtherProvidersKnownHosts: (id) =>
            repositoryPluginRegistry
              .getAll()
              .filter((candidate) => candidate.metadata.integrationId !== id)
              .flatMap((candidate) => candidate.capabilities.repository.knownHosts),
          listAccountHosts: async (id) =>
            (await providerAccounts.listAccounts(id)).map((account) => account.host),
        },
        projectId,
        providerId
      ),
    subscribeToProjectRemotes: (projectId, handler) => {
      const attached = projectManager.requireAttached(projectId);
      if (!attached.success || !attached.data.hasRepository) return undefined;
      return attached.data.gitRepository.subscribeRemotes(handler);
    },
    resolveProjectRepositoryUrls: async (projectId) => {
      const attached = projectManager.requireAttached(projectId);
      if (!attached.success || !attached.data.hasRepository) return [];
      const remotes = (
        await attached.data.git.repository.model
          .state(attached.data.repository, 'remotes')
          .snapshot()
      ).data.remotes;
      return await pullRequestRepositoryUrls(
        (url) => repositoryRouter.route(url),
        remotes.map((remote) => remote.url),
        (integrationId) => pullRequestsPluginRegistry.get(integrationId) !== undefined
      );
    },
    hostReadiness: (projectId) =>
      projectHostReadiness(
        {
          requireAttached: (id) => projectManager.requireAttached(id),
          hostAvailabilityState: (host) => desktopRuntimes.hostAvailability.state(host),
        },
        projectId
      ),
    onHostInvalidated: (handler) =>
      infrastructure.hosts.onInvalidate(({ connectionId }) => handler(connectionId)),
    resolveProjectAuthContext: async (projectId, integrationId) =>
      await resolvePullRequestAccount(
        resolveProjectIntegrationAccount,
        projectId,
        integrationId,
        integrationPluginRegistry.get(integrationId)?.metadata.name ?? integrationId
      ),
  });
  // Answers the PR worker's per-sync "as whom" requests through the blessed
  // resolver (spec: github-git-settings §8); before this binding, identity
  // requests fail closed and the worker skips the sync.
  bindPullRequestSyncIdentityResolver((repositoryUrl, integrationId) =>
    pullRequestsRegistration.resolveSyncIdentity(repositoryUrl, integrationId)
  );
  bindPullRequestIntegrationResolver((repositoryUrl) =>
    resolvePullRequestIntegration((url) => repositoryRouter.route(url), repositoryUrl)
  );
  const githubRepositories = createGitHubRepositoryService({
    listAccounts: () => providerAccounts.listAccounts('github'),
    readCredentials: readGitHubCredentials,
  });
  const gitlabRepositories = createGitLabRepositoryService({
    listAccounts: () => providerAccounts.listAccounts('gitlab'),
    readCredentials: createIntegrationCredentialReader(
      integrationAccountStore,
      providerAccountRegistry
    ),
  });
  // Run-once upgrade step (spec: github-git-settings §10): the legacy
  // single-token import lives behind an app-DB done-flag instead of a
  // recurring startup backfill. The KV github-account backfill retired into
  // Drizzle data migration 0046.
  const githubLegacyTokenImport = new GitHubLegacyTokenImportStep(
    legacyAccountImports,
    legacyGitHubTokens,
    githubIdentityClient
  );
  const githubServices = {
    cliImport: githubCliImporter,
    legacyTokenImport: githubLegacyTokenImport,
    repositories: githubRepositories,
  };
  setCoreServiceInstances({
    account: accountService,
    appSettings: appSettingsService,
    notifications: notificationService,
    promptLibrary: promptLibraryService,
    providerSettings: providerOverrideSettings,
  });
  try {
    await step('services:telemetry-init', () =>
      telemetryService.initialize({
        appVersion: app.getVersion(),
        isPackaged: app.isPackaged,
        installSource: app.isPackaged ? 'dmg' : 'dev',
      })
    );
  } catch (error) {
    log.warn('telemetry init failed:', error);
  }

  wireAccountTelemetry(accountService);
  projectSettingsService.initialize();
  pullRequestsRegistration.initialize();
  appService.initialize({
    acquireWorkspaceRuntime: createDesktopWorkspaceRuntimeAcquirer(runtimes, workspaceIdentity),
    emitHostEvent: (event) => desktopHostEvents.emit(undefined, event),
  });
  appScope.add(() => appService.dispose());
  await step('services:app-settings-init', () => appSettingsService.initialize());
  setTrayVisible((await appSettingsService.get('interface')).showTrayIcon);
  applyNativeTheme(await appSettingsService.get('theme'));
  await step('services:automations-init', () => automationsService.initialize());
  await step('services:notifications-init', () => notificationService.initialize());
  installUpdateNotifications(notificationService);
  browserWebContentsRegistry.setKeyboardSettings(await appSettingsService.get('keyboard'));
  setBrowserCorsRelaxationSettings(await appSettingsService.get('browser'));
  await step('services:prompt-library-init', () => promptLibraryService.initialize());
  // Plain project deletion (spec §3): the cascade reuses the task session cleanup and
  // the workspace removal verbs; nothing submits to the operations kernel.
  const projectDeletion: ProjectDeletionDependencies = {
    db,
    runtimes,
    automations: automationsService,
    getMementosRuntimeClient,
    logger: log,
    projects: projectManager,
    pullRequests: pullRequestsRegistration,
    sessionCleanup: lifecycleSessions,
    telemetry: telemetryService,
  };
  // Push-based mirror of each host's workspace registry (ADR 0005).
  const workspaceRegistrySync = new WorkspaceRegistrySyncService({
    db,
    runtimes,
    scope: appScope,
    onError: (context, error) => log.warn(context, { error }),
  });
  const conversationPreferences = getProviderSettingsService(db);
  appScope.add(() => conversationPreferences.dispose());
  const conversationSync = new ConversationSyncService({
    db,
    runtimes,
    scope: appScope,
    onError: (context, error) => log.warn(context, { error }),
  });
  const conversationBackfill = new ConversationBackfillService({
    db,
    runtimes,
    onError: (context, error) => log.warn(context, { error }),
  });
  // The operations kernel is gone (ADR 0006 demolition): best-effort cleanup of the
  // orphaned SQLite store older builds left next to the app database.
  cleanupLegacyOperationsDatabases(log);
  // The reconcile sweep (ADR 0006): tombstoned mirror rows are the durable deletion
  // queue; they converge whenever their host is reachable. Boot trigger: the local
  // host attaches once its registry sync is up; the service's internal 10-minute
  // backstop is the retry vehicle (per-item backoff, no separate scheduler).
  const reconcileSweep = new ReconcileSweepService({
    scope: appScope,
    onError: (context, error) => log.warn(context, { error: String(error) }),
  });
  reconcileSweep.registerKind(createWorkspaceDeletionSweepKind({ db, runtimes }));
  // Conversations sweep after workspaces: the same-host ordering heuristic lets a
  // workspace cascade's freshly written conversation tombstones converge in the same
  // pass; correctness never depends on the order (ADR 0006).
  reconcileSweep.registerKind(createConversationDeletionSweepKind({ db, runtimes }));
  const hostAttachments = new HostAttachmentRegistry({
    scope: appScope,
    hosts: infrastructure.hosts,
    logger: log,
  });
  // Registration order is the per-host convergence order. Backfills precede the
  // authoritative live subscription, and workspace convergence precedes deletion sweeps.
  hostAttachments.register({
    label: 'conversation-sync',
    async attach(host) {
      await conversationBackfill.backfillHost(host);
      await conversationSync.attachHost(host);
    },
    detach: (host) => conversationSync.detachHost(host),
  });
  hostAttachments.register({
    label: 'workspace-registry-sync',
    async attach(host) {
      const backfill = await workspaceRegistryBackfill.backfillHost(host);
      if (backfill.status !== 'complete') return;
      await workspaceRegistrySync.attachHost(host);
      reconcileSweep.attachHost(host);
    },
    detach(host) {
      workspaceRegistrySync.detachHost(host);
      reconcileSweep.detachHost(host);
    },
  });
  hostAttachments.register({
    label: 'automations-tombstone-sweep',
    attach: async (host) => {
      if (!isLocalHostRef(host)) await automationsService.sweepDeletionTombstones();
    },
    detach: () => {},
  });
  // "Sync local settings" (spec: release-code-prep §6): mirror the local
  // watcherExclude to hosts whose toggle is ON — on attach, on local change,
  // and when the toggle flips ON. Fire-and-forget so a slow host never blocks
  // the per-host attachment chain; failures are logged inside the service.
  const localSettingsSync = new LocalSettingsSync({
    runtimes,
    getWatcherExclude: async () => (await appSettingsService.get('files')).watcherExclude,
    isSyncEnabled: async (connectionId) => {
      const machines = await infrastructure.ssh.machines.getMachines();
      return machines.find((machine) => machine.id === connectionId)?.syncLocalSettings ?? false;
    },
    logger: log,
  });
  hostAttachments.register({
    label: 'local-settings-sync',
    attach: (host) => {
      void localSettingsSync.attachHost(host);
    },
    detach: (host) => localSettingsSync.detachHost(host),
  });
  const handleLocalSettingsSyncChanged = (key: AppSettingsKey) => {
    if (key === 'files') void localSettingsSync.handleLocalSettingsChanged();
  };
  appSettingsService.on('app-settings:changed', handleLocalSettingsSyncChanged);
  appScope.add(() => {
    appSettingsService.off('app-settings:changed', handleLocalSettingsSyncChanged);
  });
  appScope.add(
    infrastructure.ssh.machines.on('machine:sync-local-settings-changed', (event) => {
      void localSettingsSync.handleSyncToggled(event.connectionId, event.enabled);
    })
  );
  // Tombstoned-while-reachable trigger: constructed here (composition root) and
  // installed on the module bridge the tombstone write paths poke.
  const reconcileSweepTriggers = createReconcileSweepTriggers();
  installReconcileSweepTriggers(reconcileSweepTriggers);
  appScope.add(
    reconcileSweepTriggers.subscribe((host) => {
      void reconcileSweep.sweepHost(host);
    })
  );
  const sessionHygieneDependencies = {
    agentStatus: agentStatusService,
    createSessionIntentStores: createDesktopSessionIntentStores,
    logger: log,
  };
  const sessionHygieneSweep = startPeriodicSweep({
    scope: appScope,
    intervalMs: 10 * 60 * 1000,
    run: () => sweepSessionHygiene(db, sessionHygieneDependencies),
    onError: (error) => {
      log.warn('session hygiene sweep failed', { error: String(error) });
    },
  });
  void sessionHygieneSweep.runNow().catch((error) => {
    log.warn('session hygiene sweep failed', { error: String(error) });
  });
  // Local MCP server: exposes Emdash's task tools to agents over loopback HTTP.
  // Constructed here so the MCP wire controller can resolve the managed "emdash"
  // agent-config entry; the listener itself starts in the background phase.
  const mcpServer = createEmdashMcpServer({
    appSettings: appSettingsService,
    appVersion: app.getVersion(),
    confirmDataLoss: createConfirmDataLoss(),
    db,
    logger: log,
    projects: projectManager,
    runtimes,
    readProviderSettings: (key) => conversationPreferences.read(key),
    readMcpProviderEnvs: () => readMcpProviderEnvs(providerOverrideSettings),
    startInitialConversation: createStartInitialConversation({
      db,
      logger: log,
      runtimes,
      taskSessions: taskSessionManager,
      sessionLaunchContexts,
      telemetry: telemetryService,
      workspaceIdentity,
      getProviderEnv: async (providerId) =>
        (await providerOverrideSettings.getItem(providerId))?.env,
    }),
    tasks: taskService,
    telemetry: telemetryService,
    tokenFilePath: join(app.getPath('userData'), 'mcp-token'),
    workspaceIdentity,
  });
  appScope.add(() => mcpServer.stop());
  return {
    account: accountService,
    automations: automationsService,
    github: githubServices,
    gitlabRepositories,
    gitCredentials,
    hostIsReachable,
    hostAttachments,
    issueProviders,
    notifications: notificationService,
    previewServerAccess,
    promptLibrary: promptLibraryService,
    projectDeletion,
    projects: projectManager,
    projectSettings: projectSettingsService,
    providerSettings: providerOverrideSettings,
    pullRequestsRegistration,
    search: searchService,
    sessionLaunchContexts,
    taskService,
    taskSessions: taskSessionManager,
    usage,
    workspacePlacement,
    conversationSync,
    reconcileSweep,
    mcpServer,
  };
}

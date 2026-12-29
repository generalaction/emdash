import { runWithTimeout } from '@emdash/shared/scheduling';
import type { EmdashAccountService } from '@core/features/account/node/services/emdash-account-service';
import { submitFeedback } from '@core/features/account/node/submit-feedback';
import { provisionWorkspaceErrorToWorkspaceError } from '@core/features/workspaces/node/wire-controller';
import type { DesktopControllerContext } from '@core/manifests/node/controllers';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import {
  applySettingsRuntimeState,
  type SettingsRuntimePort,
} from '@core/services/settings/node/wire-controller';
import { appOperations } from '@main/core/app/controller';
import { terminalFileSources } from '@main/core/app/persist-terminal-attachment';
import { ensureAgentDependenciesProbed } from '@main/core/dependencies/dependency-managers';
import { getTerminalColorEnv } from '@main/core/terminal-shell/color-env';
import { withCompensation } from '@main/core/utils/compensation';
import { getGitExecutable } from '@main/core/utils/exec';
import { legacyPortOperations } from '@main/db/legacy-port/controller';
import type { DesktopRuntimes } from '@main/gateway/desktop-runtimes';
import { setBrowserCorsRelaxationSettings } from '@main/host/browser/browser-profile-session';
import { browserWebContentsRegistry } from '@main/host/browser/browser-webcontents-registry';
import { browserOperations } from '@main/host/browser/controller';
import { createDevPerfOperations } from '@main/host/dev-perf/controller-operations';
import { writeRendererLogEntry } from '@main/host/file-logger';
import { setTrayVisible } from '@main/host/tray';
import { updateOperations } from '@main/host/updates/controller-operations';
import { waitlistOperations } from '@main/host/waitlist/controller-operations';
import { applyNativeTheme } from '@main/host/window';
import { log } from '@main/lib/logger';
import { telemetryService } from '@main/lib/telemetry';
import type { DatabaseBundle } from './phases/database';
import type { ServicesBundle } from './phases/services';

// Well within the 30 s deadline of the import call, which has already committed by then.
const IMPORT_REFRESH_TIMEOUT_MS = 10_000;

export function wireAccountTelemetry(accountService: EmdashAccountService): void {
  accountService.on('accountChanged', (username, userId, email) => {
    void telemetryService.identify(username, userId, email);
  });
  accountService.on('accountCleared', () => {
    telemetryService.clearIdentity();
  });
}

export type DesktopControllerOptions = Omit<
  DesktopControllerContext,
  'hosts' | 'runtimes' | 'scope' | 'ssh'
>;

export function createDesktopWireOptions(
  database: DatabaseBundle,
  services: ServicesBundle,
  runtimes: DesktopRuntimes
): DesktopControllerOptions {
  const taskService = services.taskService;
  const github = services.github;
  const settingsRuntime: SettingsRuntimePort = {
    setKeyboardSettings: (settings) => browserWebContentsRegistry.setKeyboardSettings(settings),
    setBrowserSettings: setBrowserCorsRelaxationSettings,
    setTheme: applyNativeTheme,
    setTrayVisible,
  };
  return {
    terminalFileSources,
    accountService: services.account,
    agentDependencies: { ensureAgentDependenciesProbed },
    appSettings: database.appSettings,
    automations: services.automations,
    browserOperations,
    compensation: withCompensation,
    db: database.db,
    devPerfOperations: createDevPerfOperations(runtimes),
    editorBuffer: database.editorBuffer,
    github: {
      cliAccountImporter: github.cliImport,
      repositoryService: github.repositories,
    },
    gitlabRepositories: services.gitlabRepositories,
    gitCredentials: services.gitCredentials,
    getGitExecutable,
    hostAvailability: runtimes.hostAvailability,
    hostOperations: {
      openExternal: ({ url }) => appOperations.openExternal(url),
      openPath: ({ ref }) => appOperations.openPath(ref),
      showWorkspaceItemInFolder: (input) => appOperations.showWorkspaceItemInFolder(input),
      clipboardWriteText: ({ text }) => appOperations.clipboardWriteText(text),
      persistDroppedBlob: (input) => appOperations.persistDroppedBlob(input),
      persistClipboardImage: () => appOperations.persistClipboardImage(),
      showTerminalContextMenu: (input) => appOperations.showTerminalContextMenu(input),
      setMenuKeybindings: (input) => appOperations.setMenuKeybindings(input),
      quit: () => appOperations.quit(),
      resolveQuitConfirmation: (input) => appOperations.resolveQuitConfirmation(input),
      ackShutdownFlush: () => appOperations.ackShutdownFlush(),
      shutdownReady: () => appOperations.shutdownReady(),
      openIn: (input) => appOperations.openIn(input),
      checkInstalledApps: () => appOperations.checkInstalledApps(),
      checkLegacyMsiInstall: () => appOperations.checkLegacyMsiInstall(),
      listInstalledFonts: () => appOperations.listInstalledFonts(),
      openSelectDirectoryDialog: (input) => appOperations.openSelectDirectoryDialog(input),
      openSelectAudioFileDialog: (input) => appOperations.openSelectAudioFileDialog(input),
      saveTextFile: (input) => appOperations.saveTextFile(input),
      readAudioFileDataUrl: ({ filePath }) => appOperations.readAudioFileDataUrl(filePath),
      minimizeWindow: () => appOperations.minimizeWindow(),
      toggleMaximizeWindow: () => appOperations.toggleMaximizeWindow(),
      closeWindow: () => appOperations.closeWindow(),
      isWindowMaximized: () => appOperations.isWindowMaximized(),
      getPlatform: () => appOperations.getPlatform(),
      getPlatformDisplayName: () => appOperations.getPlatformDisplayName(),
      getDiagnosticLogAttachment: () => appOperations.getDiagnosticLogAttachment(),
      submitFeedback: (input) => submitFeedback(services.account, log, input),
    },
    hostIsReachable: services.hostIsReachable,
    issueProviders: services.issueProviders,
    legacyPortOperations: {
      ...legacyPortOperations,
      runImport: async (input) => {
        let refreshed: Promise<unknown> = Promise.resolve();
        const result = await legacyPortOperations.runImport(input, {
          onDataReplaced: () => {
            database.appSettings.reload();
            services.providerSettings.clearCache();
            refreshed = Promise.all([
              // Detaches the replaced projects, which would otherwise keep fetching and writing
              // for rows that are gone. Projects that still exist attach again from their new row.
              services.projects.invalidateAll('database-replaced'),
              // Registers the imported workspaces and conversations with their hosts. Until then
              // imported tasks cannot be opened.
              services.hostAttachments.reattachHosts(),
            ]);
          },
        });
        if (!result.success) return result;
        // On timeout this finishes in the background, as the registration does after a launch.
        await runWithTimeout(() => refreshed, {
          timeoutMs: IMPORT_REFRESH_TIMEOUT_MS,
        }).catch((error) =>
          log.warn('Replaced projects or imported workspaces are still being refreshed', { error })
        );
        // The import clears and refills the live database without entity events, so nothing
        // else indexes the rows it brings in, re-queries the live lists or applies the settings.
        services.search.rebuildIndex();
        appDbPokes.projects.poke({});
        appDbPokes.tasks.poke({});
        appDbPokes.workspaces.poke({});
        appDbPokes.conversations.poke({});
        await applySettingsRuntimeState(database.appSettings, settingsRuntime);
        return result;
      },
    },
    logger: log,
    loggingOperations: {
      writeRendererLog: (input) => writeRendererLogEntry(input),
    },
    notifications: services.notifications,
    previewServerAccess: services.previewServerAccess,
    projectDeletion: services.projectDeletion,
    promptLibrary: services.promptLibrary,
    projects: services.projects,
    projectSettings: services.projectSettings,
    pullRequestsRegistration: services.pullRequestsRegistration,
    providerSettings: services.providerSettings,
    reconcileSweep: services.reconcileSweep,
    search: services.search,
    sessionLaunchContexts: services.sessionLaunchContexts,
    runtimeClients: {
      getMementosRuntimeClient: async () => runtimes.clients.mementos,
      getPullRequestsRuntimeClient: async () => runtimes.clients.pullRequests,
    },
    settingsRuntime,
    telemetry: telemetryService,
    taskService,
    taskSessions: services.taskSessions,
    terminalShell: {
      getColorEnv: getTerminalColorEnv,
    },
    updateOperations,
    usage: services.usage,
    waitlistOperations,
    workspaceIdentity: database.workspaceIdentity,
    workspacePlacement: services.workspacePlacement,
    workspaces: {
      async provisionTask(taskId, signal) {
        const result = await taskService.provisionWorkspace(taskId, signal);
        return result.success
          ? result
          : { success: false, error: provisionWorkspaceErrorToWorkspaceError(result.error) };
      },
      reprovisionWorkspace: (workspaceId, options) =>
        taskService.reprovisionWorkspace(workspaceId, options),
    },
  };
}

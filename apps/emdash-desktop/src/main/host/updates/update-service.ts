import type { Disposable } from '@emdash/shared/concurrency';
import _electronUpdater, {
  type ProgressInfo,
  type UpdateInfo,
  type Logger as UpdaterLogger,
} from 'electron-updater';
import { updateEvents } from '@core/features/updates/node';
import { IS_CANARY, UPDATE_CHANNEL } from '@core/primitives/app-identity/api/app-identity';
import { resolveAppVersion } from '@main/core/app/utils';
import { log } from '@main/lib/logger';
import { canInstallSilently } from './silent-install';
import { formatUpdaterError, getUpdaterErrorDetails, sanitizeUpdaterLogArgs } from './utils';

let autoUpdater: typeof _electronUpdater.autoUpdater | undefined;

function getAutoUpdater(): typeof _electronUpdater.autoUpdater {
  autoUpdater ??= _electronUpdater.autoUpdater;
  return autoUpdater;
}

const ALLOW_PRERELEASE = IS_CANARY;
const ALLOW_DOWNGRADE = false;
const CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const STARTUP_DELAY_MS = 30 * 1000; // 30 seconds
const INSTALL_RESTART_GUARD_TIMEOUT_MS = 2 * 60 * 1000;
const SILENT_CHECK_TIMEOUT_MS = 5 * 1000;

/** Whether an install may run without the wizard. An error or a slow check means no. */
async function shouldInstallSilently(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, SILENT_CHECK_TIMEOUT_MS, false);
  });
  try {
    return await Promise.race([canInstallSilently(), timeout]);
  } catch (error) {
    log.warn('Silent install check failed, not installing silently', { error });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface UpdateState {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error';
  lastCheck?: Date;
  nextCheck?: Date;
  currentVersion: string;
  availableVersion?: string;
  updateInfo?: UpdateInfo;
  downloadProgress?: {
    bytesPerSecond: number;
    percent: number;
    transferred: number;
    total: number;
  };
  error?: string;
  errorDetails?: string;
  rollbackVersion?: string;
  releaseNotes?: string;
}

export interface UpdateNotificationPublisher {
  available(version: string): void;
  downloaded(version: string): void;
  error(message: string): void;
}

export class UpdateService implements Disposable {
  private updateState: UpdateState;
  private checkTimer?: NodeJS.Timeout;
  private currentCheckPromise: Promise<UpdateInfo | null> | null = null;
  private currentDownloadPromise: Promise<void> | null = null;
  private initialized = false;
  private active = false;
  private installRequested = false;
  private installOnQuitCheck = 0;
  private installRestartGuardTimer?: NodeJS.Timeout;
  private notificationPublisher?: UpdateNotificationPublisher;

  constructor() {
    this.updateState = {
      status: 'idle',
      currentVersion: 'unknown',
    };
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    this.updateState.currentVersion = await resolveAppVersion();

    if (import.meta.env.DEV) return;

    this.setupAutoUpdater();
    this.setupEventListeners();
    this.active = true;

    log.info('AutoUpdateService initialized', {
      version: this.updateState.currentVersion,
      channel: UPDATE_CHANNEL,
    });

    this.scheduleNextCheck(STARTUP_DELAY_MS);
  }

  setNotificationPublisher(publisher: UpdateNotificationPublisher): void {
    this.notificationPublisher = publisher;
  }

  private setupAutoUpdater(): void {
    const autoUpdater = getAutoUpdater();
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = process.platform !== 'win32';
    autoUpdater.autoRunAppAfterInstall = true;
    autoUpdater.allowPrerelease = ALLOW_PRERELEASE;
    autoUpdater.allowDowngrade = ALLOW_DOWNGRADE;
    autoUpdater.requestHeaders = { 'Cache-Control': 'no-cache' };

    const updaterLogger: UpdaterLogger = {
      info: (...args: unknown[]) => log.debug('[autoUpdater]', ...sanitizeUpdaterLogArgs(args)),
      warn: (...args: unknown[]) => log.warn('[autoUpdater]', ...sanitizeUpdaterLogArgs(args)),
      error: (...args: unknown[]) => log.error('[autoUpdater]', ...sanitizeUpdaterLogArgs(args)),
    };
    autoUpdater.logger = updaterLogger;
  }

  private setupEventListeners(): void {
    const autoUpdater = getAutoUpdater();
    autoUpdater.on('checking-for-update', () => {
      if (this.hasPendingUpdate) return;
      this.updateState.status = 'checking';
      this.updateState.lastCheck = new Date();
      updateEvents.emit(undefined, { type: 'checking' });
    });

    autoUpdater.on('update-available', (info: UpdateInfo) => {
      if (this.hasPendingUpdate) return;
      this.clearError();
      this.updateState.status = 'available';
      this.updateState.availableVersion = info.version;
      this.updateState.updateInfo = info;
      updateEvents.emit(undefined, { type: 'available', version: info.version });
      this.publishNotification((publisher) => publisher.available(info.version));
    });

    autoUpdater.on('update-not-available', () => {
      if (this.hasPendingUpdate) return;
      this.clearError();
      this.updateState.status = 'idle';
      updateEvents.emit(undefined, { type: 'not-available' });
    });

    autoUpdater.on('error', (err: Error) => this.handleError(err));

    autoUpdater.on('download-progress', (progressObj: ProgressInfo) => {
      if (this.updateState.status !== 'downloading') return;
      this.updateState.downloadProgress = {
        bytesPerSecond: progressObj.bytesPerSecond,
        percent: progressObj.percent,
        transferred: progressObj.transferred,
        total: progressObj.total,
      };
      updateEvents.emit(undefined, {
        type: 'progress',
        bytesPerSecond: progressObj.bytesPerSecond,
        percent: progressObj.percent,
        transferred: progressObj.transferred,
        total: progressObj.total,
      });
    });

    autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
      this.clearError();
      this.updateState.status = 'downloaded';
      this.updateState.rollbackVersion = this.updateState.currentVersion;
      updateEvents.emit(undefined, { type: 'downloaded', version: info.version });
      this.publishNotification((publisher) => publisher.downloaded(info.version));
    });
  }

  private scheduleNextCheck(delay = CHECK_INTERVAL_MS): void {
    if (this.checkTimer) {
      clearTimeout(this.checkTimer);
    }
    this.updateState.nextCheck = new Date(Date.now() + delay);
    this.checkTimer = setTimeout(() => {
      this.checkForUpdates().catch((e) => {
        log.error('Scheduled update check failed:', e);
      });
    }, delay);
  }

  async checkForUpdates(): Promise<UpdateInfo | null> {
    if (!this.active) return null;
    if (this.hasPendingUpdate) {
      this.scheduleNextCheck();
      return this.updateState.updateInfo ?? null;
    }
    if (this.currentCheckPromise) return this.currentCheckPromise;

    this.currentCheckPromise = this._performCheck().finally(() => {
      this.currentCheckPromise = null;
      this.scheduleNextCheck();
    });

    return this.currentCheckPromise;
  }

  private async _performCheck(): Promise<UpdateInfo | null> {
    if (this.updateState.status === 'error') {
      this.updateState.status = 'idle';
      this.clearError();
    }

    log.info('Checking for updates...', {
      channel: UPDATE_CHANNEL,
      currentVersion: this.updateState.currentVersion,
    });

    const result = await getAutoUpdater().checkForUpdatesAndNotify();
    return result?.updateInfo ?? null;
  }

  downloadUpdate(): void {
    if (!this.active) throw new Error('Update service is not active');
    if (this.hasPendingUpdate) return;

    if (this.updateState.status === 'error' && this.updateState.availableVersion) {
      this.updateState.status = 'available';
    }
    if (this.updateState.status !== 'available') {
      throw new Error(`Cannot download: status is "${this.updateState.status}", not "available"`);
    }
    if (!this.updateState.availableVersion) {
      throw new Error('No version information available for download');
    }

    this.clearError();
    this.updateState.downloadProgress = undefined;
    this.updateState.status = 'downloading';
    this.currentDownloadPromise = Promise.resolve()
      .then(async () => {
        this.decideInstallOnQuit();
        await getAutoUpdater().downloadUpdate();
      })
      .catch((error: unknown) => this.handleError(error))
      .finally(() => {
        this.currentDownloadPromise = null;
      });
    updateEvents.emit(undefined, {
      type: 'downloading',
      version: this.updateState.availableVersion,
    });
  }

  /**
   * Quitting after a download always installs silently, so on Windows it stays off until the check
   * allows it. electron-updater adds its quit handler when a download finishes, and only if the
   * flag is on by then. The download does not wait for the check.
   */
  private decideInstallOnQuit(): void {
    if (process.platform !== 'win32') return;
    this.disableInstallOnQuit();
    const check = this.installOnQuitCheck;
    void shouldInstallSilently().then((silent) => {
      if (check === this.installOnQuitCheck) getAutoUpdater().autoInstallOnAppQuit = silent;
    });
  }

  /** Also drops a running check. Windows only: the macOS updater reads the flag on Restart. */
  private disableInstallOnQuit(): void {
    if (process.platform !== 'win32') return;
    this.installOnQuitCheck++;
    getAutoUpdater().autoInstallOnAppQuit = false;
  }

  private get hasPendingUpdate(): boolean {
    return (
      this.currentDownloadPromise !== null ||
      this.updateState.status === 'downloading' ||
      this.updateState.status === 'downloaded' ||
      this.updateState.status === 'installing'
    );
  }

  private clearError(): void {
    this.updateState.error = undefined;
    this.updateState.errorDetails = undefined;
  }

  private handleError(error: unknown): void {
    if (this.updateState.status === 'installing') {
      log.warn('Ignoring auto-updater error while install is in progress');
      return;
    }
    const message = formatUpdaterError(error);
    const details = getUpdaterErrorDetails(error);
    if (
      this.updateState.status === 'error' &&
      this.updateState.error === message &&
      this.updateState.errorDetails === details
    )
      return;
    log.error('Auto-updater error:', message);
    this.updateState.status = 'error';
    this.updateState.error = message;
    this.updateState.errorDetails = details;
    updateEvents.emit(undefined, { type: 'error', message, details });
    this.publishNotification((publisher) => publisher.error(message));
  }

  quitAndInstall(): void {
    if (!this.active) throw new Error('Update service is not active');
    if (this.installRequested) {
      log.info('quitAndInstall ignored: install already requested');
      return;
    }

    if (this.updateState.status !== 'downloaded') {
      throw new Error(
        `Cannot install update: status is "${this.updateState.status}", expected "downloaded"`
      );
    }

    // A quit while Restart is still checking must not install silently.
    this.disableInstallOnQuit();
    this.installRequested = true;
    this.updateState.status = 'installing';
    updateEvents.emit(undefined, { type: 'installing' });

    log.info('Installing update', {
      fromVersion: this.updateState.currentVersion,
      toVersion: this.updateState.availableVersion,
    });

    const clearGuard = () => {
      if (this.installRestartGuardTimer) {
        clearTimeout(this.installRestartGuardTimer);
        this.installRestartGuardTimer = undefined;
      }
    };

    const rollback = (reason: string) => {
      clearGuard();
      this.installRequested = false;
      this.updateState.status = 'downloaded';
      if (this.updateState.availableVersion) {
        updateEvents.emit(undefined, {
          type: 'downloaded',
          version: this.updateState.availableVersion,
        });
        this.publishNotification((publisher) =>
          publisher.downloaded(this.updateState.availableVersion!)
        );
      }
      log.error(reason);
    };

    this.installRestartGuardTimer = setTimeout(() => {
      rollback('quitAndInstall timed out before app quit; allowing retry');
    }, INSTALL_RESTART_GUARD_TIMEOUT_MS);

    const install = async () => {
      const silent = await shouldInstallSilently();
      try {
        getAutoUpdater().quitAndInstall(silent, true);
      } catch (error) {
        rollback(`quitAndInstall threw: ${formatUpdaterError(error)}`);
      }
    };
    setTimeout(() => void install(), 250);
  }

  async fetchReleaseNotes(): Promise<string | null> {
    try {
      if (!this.updateState.updateInfo) {
        return null;
      }

      const releaseNotes = this.updateState.updateInfo.releaseNotes;
      if (releaseNotes) {
        const normalizedReleaseNotes =
          typeof releaseNotes === 'string'
            ? releaseNotes
            : releaseNotes
                .map((note) => note.note)
                .filter((note): note is string => typeof note === 'string' && note.length > 0)
                .join('\n\n');
        if (normalizedReleaseNotes) {
          this.updateState.releaseNotes = normalizedReleaseNotes;
          return normalizedReleaseNotes;
        }
      }

      const version = this.updateState.availableVersion;
      if (!version) return null;

      const response = await fetch(
        `https://api.github.com/repos/generalaction/emdash/releases/tags/v${version}`
      );

      if (response.ok) {
        const data = (await response.json()) as { body?: string };
        const notes = data.body || 'No release notes available';
        this.updateState.releaseNotes = notes;
        return notes;
      }

      return null;
    } catch (error) {
      log.error('Failed to fetch release notes:', error);
      return null;
    }
  }

  getState(): UpdateState {
    return { ...this.updateState };
  }

  get isInstallRequested(): boolean {
    return this.installRequested;
  }

  get isActive(): boolean {
    return this.active;
  }

  private publishNotification(publish: (publisher: UpdateNotificationPublisher) => void): void {
    if (!this.notificationPublisher) return;
    try {
      publish(this.notificationPublisher);
    } catch (error) {
      log.warn('Failed to publish update notification', { error });
    }
  }

  dispose(): void {
    if (this.checkTimer) {
      clearTimeout(this.checkTimer);
      this.checkTimer = undefined;
    }
    if (this.installRestartGuardTimer) {
      clearTimeout(this.installRestartGuardTimer);
      this.installRestartGuardTimer = undefined;
    }
  }
}

export const updateService = new UpdateService();

import type { HostRef } from '@emdash/core/primitives/host/api';
import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import { app, type BrowserWindow } from 'electron';
import { desktopHostEvents } from '@core/features/workbench/node';
import type { DesktopHostEvent } from '@core/primitives/desktop-host/api/host-contract';
import { getActiveSessionSummary } from '@main/host/sessions/active-session-summary';
import { updateService } from '@main/host/updates/update-service';
import { log } from '@main/lib/logger';
import { createShutdownCoordinator } from './coordinator';
import { retryFailedEditorBufferClears, runQuitCleanup } from './phases';

let sessionSummarySource:
  | { runtimes: RuntimeBroker; attachedHosts: () => readonly HostRef[] }
  | undefined;

const shutdownCoordinator = createShutdownCoordinator({
  emit: (event) => desktopHostEvents.emit(undefined, event),
  getActiveSessionSummary: () => {
    if (!sessionSummarySource) {
      throw new Error('Shutdown runtime clients have not been configured');
    }
    return getActiveSessionSummary(
      sessionSummarySource.runtimes,
      sessionSummarySource.attachedHosts()
    );
  },
  isInstallRequested: () => updateService.isInstallRequested,
  runCleanup: runQuitCleanup,
  exit: (code) => app.exit(code),
});

let registered = false;

export function configureShutdownRuntimeClients(
  runtimes: RuntimeBroker,
  attachedHosts: () => readonly HostRef[]
): void {
  sessionSummarySource = { runtimes, attachedHosts };
}

export function registerQuitHandler(): void {
  if (registered) return;
  registered = true;
  app.on('before-quit', (event) => {
    event.preventDefault();
    void shutdownCoordinator.handleQuitRequested();
  });
}

export function resolveQuitConfirmation(requestId: string, confirmed: boolean): void {
  shutdownCoordinator.resolveQuitConfirmation(requestId, confirmed);
}

export function ackShutdownFlush(): void {
  shutdownCoordinator.ackShutdownFlush();
}

export function markShutdownReady(): void {
  shutdownCoordinator.markShutdownReady();
}

export function watchWindow(window: BrowserWindow): void {
  shutdownCoordinator.watchWindow(window);
  requestBackupFlushes(
    window,
    (event) => desktopHostEvents.emit(undefined, event),
    retryFailedEditorBufferClears
  );
}

/**
 * Asks the renderer to write pending unsaved-buffer backups when Windows starts ending the
 * session (`query-session-end`, `session-end`; emitted on Windows only) and when the window
 * loses focus. The backups are written by this process, which outlives the workers by about a
 * second. The session end is never held or vetoed, and nothing waits for the writes.
 */
export function requestBackupFlushes(
  window: Pick<BrowserWindow, 'on'>,
  emit: (event: Extract<DesktopHostEvent, { type: 'flush-editor-backups' }>) => void,
  retryFailedClears: () => void = () => {}
): void {
  const onSessionEnd = (name: string) => () => {
    log.info(`${name}: asking the renderer to write pending editor backups`);
    emit({ type: 'flush-editor-backups', reason: 'session-end' });
  };
  window.on('query-session-end', onSessionEnd('query-session-end'));
  window.on('session-end', onSessionEnd('session-end'));
  window.on('blur', () => {
    emit({ type: 'flush-editor-backups', reason: 'window-blur' });
    retryFailedClears();
  });
}

export function isShutdownInProgress(): boolean {
  return shutdownCoordinator.isShutdownInProgress();
}

export function shouldAllowWindowClose(): boolean {
  return shutdownCoordinator.state === 'shutting-down' || updateService.isInstallRequested;
}

export { createShutdownCoordinator, runQuitCleanup };
export type {
  QuitState,
  ShutdownCoordinator,
  ShutdownCoordinatorDependencies,
} from './coordinator';

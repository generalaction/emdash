import { config as dotenvConfig } from 'dotenv';
import { app, ipcMain } from 'electron';
import { log } from '@main/lib/logger';
import { runBootPreflight } from './boot/preflight';
import { isBootAborted, type BootSignals } from './boot/types';
import {
  clearBootMarkerIfStillBooting,
  describeCrashLoop,
  markBootSuccessful,
  observePreviousBoot,
  recordBootFailure,
  takeNormalStartRequest,
  writeBootingMarker,
} from './core/boot-guard';
import { notifyBootSettledForReport, recordUsableWorkspace } from './core/boot-report';
import { onBootSettled, reportBootSuccessSignal, bootSuccessSignalsSeen } from './core/boot-status';
import { startBootWatchdog, type BootWatchdogTrigger } from './core/boot-watchdog';
import { getAppConfig, loadAppConfig, setAppConfig, type AppConfig } from './core/config';
import { step } from './core/phase';

const CRASH_LOOP_THRESHOLD = 2;

export async function main(): Promise<void> {
  log.info('boot-timeline', {
    mark: 'main-entered',
    sinceProcessStartMs: Date.now() - (process.getCreationTime() ?? Date.now()),
  });
  if (import.meta.env.DEV) {
    dotenvConfig({ path: '.env.local', override: false });
  }

  const config = loadAppConfig();
  setAppConfig(config);
  const signals: BootSignals = { windowPhaseReady: false };

  try {
    await runBootPreflight(config, signals);
    const previousBoot = observePreviousBoot(config);
    if (previousBoot.failures >= CRASH_LOOP_THRESHOLD && !takeNormalStartRequest(previousBoot)) {
      // A crash-looping install gets the recovery window INSTEAD of the main
      // window — it must never flash the main window first.
      const { enterSafeMode } = await import('./core/recovery');
      const crashLoop = new Error(describeCrashLoop(previousBoot));
      if (previousBoot.lastFailureTimedOut) crashLoop.name = 'TimeoutError';
      signals.windowPhaseReady = false;
      await enterSafeMode(crashLoop);
      return;
    }

    // Boot is now in progress: the marker is written before the window exists
    // so a failure anywhere in the window-first chain is counted, and boot only
    // counts as successful when BOTH the backend chain and the window's
    // did-finish-load have fired (see boot-status).
    writeBootingMarker(config);
    onBootSettled(markBootSuccessful);
    const watchdog = startBootWatchdog({
      onTrigger: (trigger) => void handleBootWatchdogTrigger(trigger),
    });
    onBootSettled(watchdog.disarm);
    onBootSettled(notifyBootSettledForReport);
    registerBootEscapeHandler(signals);
    registerBootReportChannel();

    try {
      // Window-first: the window phase loads in its own (much smaller) chunk
      // and runs before the full backend module graph (`./boot`) is even
      // imported, so the ~0.5 s import cost is hidden behind the visible
      // window rather than delaying it.
      const { bootWindow } = await import('./boot/phases/window');
      await step('window', () => bootWindow(signals));
      const { finishBoot } = await import('./boot');
      await finishBoot(config);
    } catch (error) {
      watchdog.disarm();
      if (!isBootAborted(error)) await observeBackendBootFailure(config, error, signals);
      throw error;
    }
    reportBootSuccessSignal('backend');
  } catch (error) {
    if (isBootAborted(error)) return;
    throw error;
  }
}

/**
 * Backend failure under window-first boot: count the failure immediately (a
 * clean recovery-window quit must not erase it) and destroy the visible main
 * window so safe mode opens the standalone recovery window exactly as before.
 * The recovery module itself stays independent of the boot graph — window
 * teardown happens here, on the boot side.
 */
async function observeBackendBootFailure(
  config: AppConfig,
  error: unknown,
  signals: BootSignals
): Promise<void> {
  recordBootFailure(config, error);
  signals.windowPhaseReady = false;
  await destroyMainWindowBeforeRecovery('boot failure', { bootError: error });
  try {
    // Idempotent: finishBoot's own failure path already disposed the scope; a
    // window-phase failure (before finishBoot ran) is cleaned up here.
    const { appScope } = await import('./core/app-scope');
    await appScope.dispose(error);
  } catch (disposeError) {
    log.warn('Failed to dispose the app scope after a boot failure', { error: disposeError });
  }
}

/**
 * Actions behind the splash's "taking too long" escape hatch. They cannot ride
 * the wire — a hung backend may never register controllers — so the renderer
 * reaches them through a direct invoke channel registered before the window
 * exists.
 */
function registerBootEscapeHandler(signals: BootSignals): void {
  ipcMain.handle('emdash:boot-escape', async (_event, action: unknown) => {
    log.warn('boot escape hatch requested', { action });
    if (action === 'restart') {
      // Not a failed launch itself; a hang was already counted by the watchdog.
      clearBootMarkerIfStillBooting();
      app.relaunch();
      app.exit(0);
      return;
    }
    if (action === 'open-recovery') {
      signals.windowPhaseReady = false;
      await destroyMainWindowBeforeRecovery('boot escape hatch');
      const { enterSafeMode } = await import('./core/recovery');
      await enterSafeMode(new Error('Recovery was requested from the boot escape hatch'));
    }
  });
}

/**
 * Safe mode opens a standalone recovery window, so the (possibly visible) main
 * window must go away first. Best-effort: a teardown failure is logged and
 * recovery proceeds anyway.
 */
async function destroyMainWindowBeforeRecovery(
  reason: string,
  extra?: Record<string, unknown>
): Promise<void> {
  try {
    const { getMainWindow } = await import('@main/host/window');
    const window = getMainWindow();
    if (window && !window.isDestroyed()) window.destroy();
  } catch (teardownError) {
    log.warn(`${reason}: failed to destroy the main window`, { error: teardownError, ...extra });
  }
}

/**
 * The renderer reports the splash-gate settling (the usable-workspace moment)
 * over a direct channel; the arrival time is the measurement, so no clock
 * coordination between processes is needed.
 */
function registerBootReportChannel(): void {
  ipcMain.on('emdash:boot-usable-workspace', () => {
    recordUsableWorkspace(Date.now() - (process.getCreationTime() ?? Date.now()));
  });
}

async function handleBootWatchdogTrigger(trigger: BootWatchdogTrigger): Promise<void> {
  const signals = bootSuccessSignalsSeen();
  // A start that hangs is a failed launch, counted once whatever the user does next.
  const stalled = new Error(`Emdash did not finish starting (stuck in: ${trigger.stuckPhase})`);
  stalled.name = 'TimeoutError';
  recordBootFailure(getAppConfig(), stalled);
  log.error('boot watchdog: boot has not settled', {
    stuckPhase: trigger.stuckPhase,
    backendCompleted: signals.backend,
    windowLoaded: signals.windowLoaded,
  });
  try {
    const { telemetryService } = await import('@main/lib/telemetry');
    telemetryService.capture('boot_watchdog_triggered', {
      stuck_phase: trigger.stuckPhase,
      backend_completed: signals.backend,
      window_loaded: signals.windowLoaded,
    });
  } catch (telemetryError) {
    log.warn('boot watchdog: failed to report telemetry', { error: telemetryError });
  }
  try {
    // Direct webContents channel: a hung backend means the wire gateway may
    // never register controllers, so the escape hatch cannot ride the wire.
    const { getMainWindow } = await import('@main/host/window');
    const contents = getMainWindow()?.webContents;
    if (contents && !contents.isDestroyed()) {
      contents.send('emdash:boot-stuck', { stuckPhase: trigger.stuckPhase });
    }
  } catch (sendError) {
    log.warn('boot watchdog: failed to signal the renderer escape hatch', { error: sendError });
  }
}

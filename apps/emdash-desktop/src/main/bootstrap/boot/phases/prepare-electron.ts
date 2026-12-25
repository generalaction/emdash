import { app } from 'electron';
import devIcon from '@/assets/images/emdash/emdash-dev.png?asset';
import { initializeFileLogger, registerProcessErrorLogging } from '@main/host/file-logger';
import { registerAppScheme } from '@main/host/protocol';
import { log } from '@main/lib/logger';
import { isBootSettled } from '../../core/boot-status';
import type { AppConfig } from '../../core/config';
import { step } from '../../core/phase';
import { BootAborted, type BootSignals } from '../types';

export async function prepareElectron(config: AppConfig, signals: BootSignals): Promise<void> {
  registerAppScheme();
  initializeFileLogger();
  // Until boot settles, the boot failure path records the cause and opens Recovery.
  registerProcessErrorLogging(log, { exitOnUnhandledRejection: isBootSettled });

  app.on('second-instance', () => {
    if (signals.windowPhaseReady) void showMainWindow();
    else void focusRecoveryWindow();
  });

  if (!config.isDev && !app.requestSingleInstanceLock()) {
    app.quit();
    throw new BootAborted('Another application instance is already running');
  }

  if (config.isDev) {
    try {
      app.dock?.setIcon(devIcon);
    } catch (error) {
      log.warn('Failed to set dock icon:', error);
    }
  }

  app.on('activate', () => {
    if (signals.windowPhaseReady) void showMainWindow();
    else void focusRecoveryWindow();
  });

  // Emdash remains available from the tray when its main window is destroyed.
  // Explicit quit requests are coordinated through the before-quit handler.
  app.on('window-all-closed', () => {});

  await step('electron-app-ready', () => app.whenReady());
}

async function showMainWindow(): Promise<void> {
  const windowModule = await import('@main/host/window');
  windowModule.showMainWindow();
}

async function focusRecoveryWindow(): Promise<void> {
  const windowModule = await import('@main/host/recovery/recovery-window');
  windowModule.focusRecoveryWindow();
}

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { redactAll } from '@emdash/shared/logger';
import { app } from 'electron';
import { writeFileAtomically } from '@main/lib/atomic-file';
import { log } from '@main/lib/logger';
import { getAppConfig, type AppConfig } from './config';

type BootState = {
  booting: boolean;
  failures: number;
  /**
   * Why the most recent counted launch failed. Once the crash-loop guard trips,
   * recovery opens without booting, so this is the only place the original
   * cause survives to be shown there.
   */
  lastFailure?: string;
};

const EMPTY_BOOT_STATE: BootState = { booting: false, failures: 0 };
const BOOT_STATE_FILENAME = 'boot-state.json';
const UNFINISHED_BOOT_FAILURE =
  'The previous launch ended before startup finished: it crashed, was force-quit, or was ' +
  'restarted while still starting.';
let quitCleanupRegistered = false;

export function observePreviousBoot(config: AppConfig): BootState {
  if (config.isDev) return EMPTY_BOOT_STATE;

  const state = readBootState();
  if (!state.booting) return state;

  const observed = {
    booting: false,
    failures: state.failures + 1,
    lastFailure: UNFINISHED_BOOT_FAILURE,
  };
  writeBootState(observed);
  return observed;
}

export function describeCrashLoop(state: BootState): string {
  const summary = `Emdash entered recovery mode after ${state.failures} consecutive failed launches`;
  if (!state.lastFailure) return summary;
  return `${summary}.\n\nMost recent failure:\n${state.lastFailure}`;
}

export function writeBootingMarker(config: AppConfig): void {
  if (config.isDev) return;
  const state = readBootState();
  writeBootState({ ...state, booting: true });
  registerQuitCleanup();
}

export function markBootSuccessful(): void {
  const config = getAppConfig();
  if (config.isDev) return;
  clearBootFailureMarker();
}

/**
 * Converts the in-progress booting marker into a counted failure at the moment
 * the backend fails. Without this eager write, the failure would only be
 * counted if the process died uncleanly: quitting the recovery window fires
 * the quit cleanup, and an unguarded cleanup would erase the evidence the
 * crash-loop guard needs to open recovery instead of the main window.
 */
export function recordBootFailure(config: AppConfig, error: unknown): void {
  if (config.isDev) return;
  const state = readBootState();
  writeBootState({
    booting: false,
    failures: state.failures + 1,
    // Shown in Recovery, which users screenshot into issues: redact like the log.
    lastFailure: redactAll(error instanceof Error ? error.message : String(error)),
  });
}

/**
 * Quit-time cleanup: a quit while boot is still in progress is a user abort,
 * not a failure, so the marker is cleared. A recorded failure
 * (`booting: false`, `failures > 0`) must survive the quit so consecutive
 * failures are counted across launches.
 */
export function clearBootMarkerIfStillBooting(): void {
  if (readBootState().booting) clearBootFailureMarker();
}

export function clearBootFailureMarker(): void {
  try {
    rmSync(bootStatePath(), { force: true });
  } catch (error) {
    log.warn('Failed to clear boot failure marker', { error });
  }
}

function readBootState(): BootState {
  try {
    const parsed = JSON.parse(readFileSync(bootStatePath(), 'utf8')) as {
      booting?: unknown;
      failures?: unknown;
      lastFailure?: unknown;
    };
    if (typeof parsed.booting !== 'boolean' || typeof parsed.failures !== 'number') {
      return EMPTY_BOOT_STATE;
    }
    return {
      booting: parsed.booting,
      failures: Math.max(0, Math.trunc(parsed.failures)),
      lastFailure:
        typeof parsed.lastFailure === 'string' && parsed.lastFailure
          ? parsed.lastFailure
          : undefined,
    };
  } catch (error) {
    if (isMissingFileError(error)) return EMPTY_BOOT_STATE;
    log.warn('Failed to read boot failure marker', { error });
    return EMPTY_BOOT_STATE;
  }
}

function registerQuitCleanup(): void {
  if (quitCleanupRegistered) return;
  quitCleanupRegistered = true;
  app.once('before-quit', clearBootMarkerIfStillBooting);
}

function writeBootState(state: BootState): void {
  try {
    writeFileAtomically(bootStatePath(), JSON.stringify(state));
  } catch (error) {
    log.warn('Failed to write boot failure marker', { error });
  }
}

function bootStatePath(): string {
  return join(app.getPath('userData'), BOOT_STATE_FILENAME);
}

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TimeoutError } from '@emdash/shared/scheduling';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from './config';

const mocks = vi.hoisted(() => ({
  userDataPath: '',
}));
const testUserDataPath = join(tmpdir(), `emdash-boot-guard-${process.pid}`);

vi.mock('electron', () => ({
  app: {
    getPath: () => mocks.userDataPath,
    once: () => {},
  },
}));

import {
  clearBootFailureMarker,
  clearBootMarkerIfStillBooting,
  describeCrashLoop,
  observePreviousBoot,
  recordBootFailure,
  requestNormalStart,
  takeNormalStartRequest,
  writeBootingMarker,
} from './boot-guard';

const productionConfig = {
  isDev: false,
} as AppConfig;
const unfinishedLaunch = expect.stringContaining('ended before startup finished');

describe('boot guard', () => {
  beforeEach(() => {
    mocks.userDataPath = testUserDataPath;
    rmSync(mocks.userDataPath, { recursive: true, force: true });
    mkdirSync(mocks.userDataPath, { recursive: true });
  });

  it('counts a dirty marker from a crashed boot once', () => {
    writeBootingMarker(productionConfig);

    const crashed = { booting: false, failures: 1, lastFailure: unfinishedLaunch };
    expect(observePreviousBoot(productionConfig)).toEqual(crashed);
    expect(observePreviousBoot(productionConfig)).toEqual(crashed);
  });

  it('counts consecutive dirty boots', () => {
    writeBootingMarker(productionConfig);
    observePreviousBoot(productionConfig);
    writeBootingMarker(productionConfig);

    expect(observePreviousBoot(productionConfig)).toEqual({
      booting: false,
      failures: 2,
      lastFailure: unfinishedLaunch,
    });
  });

  it('clears the persisted state after success or a manual retry', () => {
    writeBootingMarker(productionConfig);
    clearBootFailureMarker();

    expect(existsSync(join(mocks.userDataPath, 'boot-state.json'))).toBe(false);
    expect(observePreviousBoot(productionConfig)).toEqual({ booting: false, failures: 0 });
  });

  it('counts an observed backend failure without waiting for the next launch', () => {
    writeBootingMarker(productionConfig);
    recordBootFailure(productionConfig, new Error('database disk image is malformed'));

    // The failure is already counted; the next launch must not double count.
    expect(observePreviousBoot(productionConfig)).toEqual({
      booting: false,
      failures: 1,
      lastFailure: 'database disk image is malformed',
    });
  });

  it('keeps recorded failures across a quit but clears an in-progress marker', () => {
    // Launch 1: backend fails, failure recorded, user quits the recovery window.
    writeBootingMarker(productionConfig);
    recordBootFailure(productionConfig, new Error('boom'));
    clearBootMarkerIfStillBooting();
    expect(observePreviousBoot(productionConfig)).toMatchObject({ booting: false, failures: 1 });

    // Launch 2: same again — two consecutive failures survive the quits.
    writeBootingMarker(productionConfig);
    recordBootFailure(productionConfig, new Error('boom'));
    clearBootMarkerIfStillBooting();
    expect(observePreviousBoot(productionConfig)).toMatchObject({ booting: false, failures: 2 });

    // A quit while still booting is a user abort, not a failure, and keeps the count.
    writeBootingMarker(productionConfig);
    clearBootMarkerIfStillBooting();
    expect(observePreviousBoot(productionConfig)).toMatchObject({ booting: false, failures: 2 });

    // With nothing recorded, the quit leaves no state behind.
    clearBootFailureMarker();
    writeBootingMarker(productionConfig);
    clearBootMarkerIfStillBooting();
    expect(existsSync(join(mocks.userDataPath, 'boot-state.json'))).toBe(false);
  });

  it('carries the most recent failure reason into the crash-loop message', () => {
    // Launch 1: the backend fails with a real error.
    writeBootingMarker(productionConfig);
    recordBootFailure(productionConfig, new Error('database is locked'));
    // Launch 2: boots past the guard and fails differently.
    observePreviousBoot(productionConfig);
    writeBootingMarker(productionConfig);
    recordBootFailure(productionConfig, new Error('better-sqlite3 failed to load'));

    // Launch 3: the guard trips and recovery must show the latest real cause.
    const previous = observePreviousBoot(productionConfig);
    expect(previous.failures).toBe(2);
    expect(describeCrashLoop(previous)).toBe(
      'Emdash entered recovery mode after 2 consecutive failed launches.\n\n' +
        'Most recent failure:\nbetter-sqlite3 failed to load'
    );
  });

  it('reports the most recent failure when a crash follows a recorded error', () => {
    writeBootingMarker(productionConfig);
    recordBootFailure(productionConfig, new Error('first launch error'));
    observePreviousBoot(productionConfig);
    // Launch 2 dies without reaching the failure handler.
    writeBootingMarker(productionConfig);

    expect(observePreviousBoot(productionConfig)).toEqual({
      booting: false,
      failures: 2,
      lastFailure: unfinishedLaunch,
    });
  });

  it('reads boot state written before failure reasons were recorded', () => {
    writeFileSync(
      join(mocks.userDataPath, 'boot-state.json'),
      JSON.stringify({ booting: false, failures: 2 })
    );

    const previous = observePreviousBoot(productionConfig);
    expect(previous).toEqual({ booting: false, failures: 2 });
    expect(describeCrashLoop(previous)).toBe(
      'Emdash entered recovery mode after 2 consecutive failed launches'
    );
  });

  it('redacts the recorded failure like the log', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    writeBootingMarker(productionConfig);
    recordBootFailure(productionConfig, new Error(`clone failed with token ${token}`));

    const recorded = observePreviousBoot(productionConfig).lastFailure;
    expect(recorded).not.toContain(token);
    expect(recorded).toContain('[REDACTED_GITHUB_TOKEN]');
  });

  it('remembers that the most recent counted failure was a start-up timeout', () => {
    writeBootingMarker(productionConfig);
    recordBootFailure(productionConfig, new TimeoutError(30_000));
    expect(observePreviousBoot(productionConfig)).toMatchObject({ lastFailureTimedOut: true });

    // A later launch that dies unfinished is not a timeout.
    writeBootingMarker(productionConfig);
    expect(observePreviousBoot(productionConfig)).toEqual({
      booting: false,
      failures: 2,
      lastFailure: unfinishedLaunch,
    });
  });

  describe('splash Restart', () => {
    // What the boot watchdog records when a start hangs.
    const hang = Object.assign(new Error('Emdash did not finish starting (stuck in: services)'), {
      name: 'TimeoutError',
    });

    it('neither counts as a failed launch nor erases failures already recorded', () => {
      writeBootingMarker(productionConfig);
      recordBootFailure(productionConfig, new Error('database is locked'));
      observePreviousBoot(productionConfig);
      // Launch 2 shows the escape hatch without hanging (renderer failure) and is restarted.
      writeBootingMarker(productionConfig);
      clearBootMarkerIfStillBooting();

      expect(observePreviousBoot(productionConfig)).toEqual({
        booting: false,
        failures: 1,
        lastFailure: 'database is locked',
      });
    });

    it('reaches Recovery after a launch that hangs every time is restarted twice', () => {
      for (let launch = 1; launch <= 2; launch += 1) {
        expect(observePreviousBoot(productionConfig).failures).toBe(launch - 1);
        writeBootingMarker(productionConfig);
        recordBootFailure(productionConfig, hang); // the boot watchdog trips
        clearBootMarkerIfStillBooting(); // the user presses Restart
      }

      // Launch 3: two failures, so the guard opens Recovery.
      expect(observePreviousBoot(productionConfig)).toMatchObject({
        failures: 2,
        lastFailureTimedOut: true,
      });
    });

    it('counts a hang that later fails with a real error once, with the real cause', () => {
      writeBootingMarker(productionConfig);
      recordBootFailure(productionConfig, hang);
      recordBootFailure(productionConfig, new Error('database is locked'));

      expect(observePreviousBoot(productionConfig)).toEqual({
        booting: false,
        failures: 1,
        lastFailure: 'database is locked',
      });
    });
  });

  it('lets Recovery\'s "Try again" start normally once; only a successful start clears the count', () => {
    for (let launch = 1; launch <= 2; launch += 1) {
      observePreviousBoot(productionConfig);
      writeBootingMarker(productionConfig);
      recordBootFailure(productionConfig, new TimeoutError(30_000));
    }
    requestNormalStart();

    // Next launch: the count is kept, and the request lets it start normally once.
    const requested = observePreviousBoot(productionConfig);
    expect(requested.failures).toBe(2);
    expect(takeNormalStartRequest(requested)).toBe(true);
    writeBootingMarker(productionConfig);
    recordBootFailure(productionConfig, new TimeoutError(30_000));

    // That start failed too: the launch after it opens Recovery again.
    const looped = observePreviousBoot(productionConfig);
    expect(looped.failures).toBe(3);
    expect(takeNormalStartRequest(looped)).toBe(false);

    // Try again once more, and this time the start succeeds.
    requestNormalStart();
    expect(takeNormalStartRequest(observePreviousBoot(productionConfig))).toBe(true);
    writeBootingMarker(productionConfig);
    clearBootFailureMarker(); // what markBootSuccessful does once boot settles
    expect(observePreviousBoot(productionConfig)).toEqual({ booting: false, failures: 0 });
  });

  it('is disabled in development', () => {
    const developmentConfig = { ...productionConfig, isDev: true };
    writeBootingMarker(developmentConfig);

    expect(existsSync(join(mocks.userDataPath, 'boot-state.json'))).toBe(false);
    expect(observePreviousBoot(developmentConfig)).toEqual({ booting: false, failures: 0 });
  });
});

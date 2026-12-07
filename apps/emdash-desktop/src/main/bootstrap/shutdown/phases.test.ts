import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDrizzleClient } from '@main/db/drizzleClient';
import { initializeDatabase } from '@main/db/initialize';

vi.mock('@main/core/acp/agent-status-bridge', () => ({
  acpAgentStatusBridge: { dispose: vi.fn() },
}));
vi.mock('@main/core/agent-status/agent-status-service', () => ({
  agentStatusService: { dispose: vi.fn() },
}));
vi.mock('@main/core/agent-status/tui-agent-status-bridge', () => ({
  tuiAgentStatusBridge: { dispose: vi.fn() },
}));
vi.mock('@main/host/updates/update-service', () => ({
  updateService: { dispose: vi.fn() },
}));
vi.mock('@main/lib/logger', () => ({
  log: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('../core/app-scope', () => ({
  appScope: { dispose: vi.fn() },
}));
vi.mock('../core/service-instances', () => ({
  disposeNotificationService: vi.fn(),
}));

interface CapturedTelemetryRequest {
  api_key: string;
  event: string;
  properties: Record<string, unknown>;
}

describe('shutdown telemetry session lifecycle', () => {
  let tempDir: string;
  let dbPath: string;
  let capturedEvents: CapturedTelemetryRequest[];
  const openHandles: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emdash-shutdown-telemetry-'));
    dbPath = path.join(tempDir, 'emdash.db');
    capturedEvents = [];

    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_POSTHOG_KEY', 'phc_test_key');
    vi.stubEnv('VITE_POSTHOG_HOST', 'https://telemetry.example.test');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === 'string') {
          capturedEvents.push(JSON.parse(init.body) as CapturedTelemetryRequest);
        }
        return new Response('{}', { status: 200 });
      })
    );
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    while (openHandles.length > 0) {
      const close = openHandles.pop();
      try {
        close?.();
      } catch {
        // Ignore already-closed handles during cleanup.
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function bootAppSession() {
    vi.resetModules();

    const { loadAppConfig, setAppConfig } = await import('../core/config');
    const dbInstance = await import('@main/db/instance');
    const { telemetryService } = await import('@main/lib/telemetry');
    const { configureQuitCleanupServices, runQuitCleanup } = await import('./phases');

    setAppConfig({
      ...loadAppConfig({}),
      telemetryEnabled: true,
      disableNativeDb: false,
    });

    const client = createDrizzleClient({ filePath: dbPath });
    openHandles.push(() => {
      dbInstance.resetAppDbForTests();
      if (client.sqlite.open) {
        client.close();
      }
    });
    await initializeDatabase(client.sqlite);
    dbInstance.setAppDb(client);

    configureQuitCleanupServices({
      automations: { stop: vi.fn() },
      editorBuffers: { dispose: vi.fn(), retryFailedClears: vi.fn() },
      projects: {
        dispose: vi.fn(async () => {}),
        release: vi.fn(async () => {}),
      },
      pullRequests: { dispose: vi.fn() },
      runtimes: { dispose: vi.fn(async () => {}) },
    });

    await telemetryService.initialize({
      appVersion: '1.2.14',
      isPackaged: true,
    });

    return {
      client,
      dbInstance,
      telemetryService,
      runQuitCleanup,
    };
  }

  it('clears telemetry session keys before closing the database so the next launch does not report a crash', async () => {
    const firstSession = await bootAppSession();
    const status = firstSession.telemetryService.getTelemetryStatus();
    expect(status).toMatchObject({
      enabled: true,
      envDisabled: false,
      hasKeyAndHost: true,
    });
    const firstSessionId = status.session_id;
    expect(firstSessionId).toEqual(expect.any(String));

    await vi.advanceTimersByTimeAsync(60_000);
    capturedEvents.length = 0;

    await firstSession.runQuitCleanup();
    await Promise.resolve();

    expect(() => firstSession.dbInstance.getAppDb()).toThrow(
      'App database has not been initialized'
    );
    const cleanQuitClosedEvents = capturedEvents.filter((entry) => entry.event === 'app_closed');
    expect(cleanQuitClosedEvents).toHaveLength(1);
    expect(cleanQuitClosedEvents[0]?.properties.session_id).toBe(firstSessionId);
    expect(cleanQuitClosedEvents[0]?.properties.was_crash).toBeUndefined();

    capturedEvents.length = 0;
    const secondSession = await bootAppSession();
    await Promise.resolve();

    const nextLaunchClosedEvents = capturedEvents.filter((entry) => entry.event === 'app_closed');
    expect(nextLaunchClosedEvents).toEqual([]);

    await secondSession.telemetryService.dispose();
    secondSession.dbInstance.closeAppDb();
  });

  it('reports was_crash: true on the next launch when the previous session exited without shutdown cleanup', async () => {
    const firstSession = await bootAppSession();
    const status = firstSession.telemetryService.getTelemetryStatus();
    expect(status).toMatchObject({
      enabled: true,
      envDisabled: false,
      hasKeyAndHost: true,
    });
    const crashedSessionId = status.session_id;
    expect(crashedSessionId).toEqual(expect.any(String));

    await vi.advanceTimersByTimeAsync(60_000);
    const expectedHeartbeatMs = Date.parse('2026-06-01T12:01:00.000Z');

    // Simulate an abrupt process crash before shutdown cleanup can dispose telemetry.
    vi.clearAllTimers();
    firstSession.dbInstance.closeAppDb();

    capturedEvents.length = 0;
    const secondSession = await bootAppSession();
    await Promise.resolve();

    const crashClosedEvents = capturedEvents.filter((entry) => entry.event === 'app_closed');
    expect(crashClosedEvents).toHaveLength(1);
    expect(crashClosedEvents[0]?.properties).toMatchObject({
      was_crash: true,
      session_id: crashedSessionId,
      event_ts_ms: expectedHeartbeatMs,
    });

    await secondSession.telemetryService.dispose();
    secondSession.dbInstance.closeAppDb();
  });
});

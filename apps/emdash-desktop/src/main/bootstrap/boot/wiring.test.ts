// Exhaustive over the desktop host contract: the host operations that boot wires into the
// Wire gateway implement every procedure of `desktopHostContract`, and each forwards to the
// app operation of the same name (`submitFeedback` goes to the account service instead).
//
// The operations object is typed as `DesktopHostControllerOperations`, but its entries are
// optional to TypeScript once spread into the controller, so a missing entry still compiles
// and only fails at call time ("procedure not implemented").
//
// Guards e36bb5d2bd, contract and wiring half: "Show in folder" did nothing because
// `showWorkspaceItemInFolder` was missing from the desktop host contract and from the host
// operations wired into it. Its Result-to-ActionResult mapping in the app operations is not
// tested (this test mocks the app operations).
import { deferred } from '@emdash/shared/testing';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { desktopHostContract } from '@core/primitives/desktop-host/api/host-contract';
import { appDbPokes } from '@core/services/app-db/node/pokes';

const calls = vi.hoisted(() => [] as string[]);
const legacyImport = vi.hoisted(() => vi.fn());
const applyNativeTheme = vi.hoisted(() => vi.fn());
const setTrayVisible = vi.hoisted(() => vi.fn());

vi.mock('@main/core/app/controller', () => ({
  appOperations: new Proxy(
    {},
    {
      get: (_target, name) => () => {
        calls.push(String(name));
        return { success: true };
      },
    }
  ),
}));
vi.mock('@core/features/workspaces/node/wire-controller', () => ({
  provisionWorkspaceErrorToWorkspaceError: vi.fn(),
}));
vi.mock('@main/core/app/persist-terminal-attachment', () => ({ terminalFileSources: {} }));
vi.mock('@main/core/dependencies/dependency-managers', () => ({
  ensureAgentDependenciesProbed: vi.fn(),
}));
vi.mock('@main/core/terminal-shell/color-env', () => ({ getTerminalColorEnv: vi.fn() }));
vi.mock('@main/core/utils/compensation', () => ({ withCompensation: vi.fn() }));
vi.mock('@main/db/legacy-port/controller', () => ({
  legacyPortOperations: { runImport: legacyImport },
}));
vi.mock('@main/host/browser/browser-profile-session', () => ({
  setBrowserCorsRelaxationSettings: vi.fn(),
}));
vi.mock('@main/host/browser/browser-webcontents-registry', () => ({
  browserWebContentsRegistry: { setKeyboardSettings: vi.fn() },
}));
vi.mock('@main/host/browser/controller', () => ({ browserOperations: {} }));
vi.mock('@main/host/dev-perf/controller-operations', () => ({ createDevPerfOperations: vi.fn() }));
vi.mock('@main/host/file-logger', () => ({ writeRendererLogEntry: vi.fn() }));
vi.mock('@main/host/tray', () => ({ setTrayVisible }));
vi.mock('@main/host/updates/controller-operations', () => ({ updateOperations: {} }));
vi.mock('@main/host/waitlist/controller-operations', () => ({ waitlistOperations: {} }));
vi.mock('@main/host/window', () => ({ applyNativeTheme }));
vi.mock('@main/lib/logger', () => ({ log: { warn: vi.fn() } }));
vi.mock('@main/lib/telemetry', () => ({ telemetryService: {} }));

const { createDesktopWireOptions } = await import('./wiring');

// The legacy import replaces the rows of the live database without entity events, so nothing
// else refreshes what the main process derived from them: the palette search index, the live
// project, task, workspace and conversation lists, the cached settings, the hosts' records, and
// the attached projects.
describe('legacy import wiring', () => {
  afterEach(() => {
    applyNativeTheme.mockClear();
    setTrayVisible.mockClear();
  });

  function wireImport({ registered = Promise.resolve(), detached = Promise.resolve() } = {}) {
    const calls: string[] = [];
    const appSettings = {
      reload: () => calls.push('reload-settings'),
      get: async (key: string) => (key === 'interface' ? { showTrayIcon: false } : `${key}-value`),
    };
    const services = {
      github: {},
      hostAttachments: { reattachHosts: () => (calls.push('reattach-hosts'), registered) },
      projects: {
        invalidateAll: (cause: string) => {
          calls.push(`invalidate-projects:${cause}`);
          return detached;
        },
      },
      providerSettings: { clearCache: () => calls.push('clear-provider-settings') },
      search: { rebuildIndex: () => calls.push('rebuild-index') },
    };
    for (const [name, channel] of Object.entries(appDbPokes)) {
      const stop = channel.subscription().subscribe(() => calls.push(`poke-${name}`));
      onTestFinished(stop);
    }
    const options = createDesktopWireOptions(
      { appSettings } as never,
      services as never,
      {} as never
    );
    return { calls, runImport: options.legacyPortOperations.runImport };
  }

  it('refreshes derived state once a successful import has finished', async () => {
    const { calls, runImport } = wireImport();
    legacyImport.mockImplementationOnce(async (_input, { onDataReplaced }) => {
      onDataReplaced();
      // Legacy settings are merged from here on, so the replaced ones must be gone. Any earlier,
      // the rest would be refreshed from the rows the import is about to replace.
      expect(calls).toEqual([
        'reload-settings',
        'clear-provider-settings',
        'invalidate-projects:database-replaced',
        'reattach-hosts',
      ]);
      calls.length = 0;
      return { success: true };
    });

    await expect(runImport({ sources: ['v0'] })).resolves.toEqual({ success: true });

    expect(legacyImport).toHaveBeenCalledWith({ sources: ['v0'] }, expect.anything());
    expect(calls.sort()).toEqual([
      'poke-conversations',
      'poke-projects',
      'poke-tasks',
      'poke-workspaces',
      'rebuild-index',
    ]);
    expect(applyNativeTheme).toHaveBeenCalledExactlyOnceWith('theme-value');
    expect(setTrayVisible).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each([
    ['the imported workspaces are registered', 'registered'],
    ['the replaced projects are detached', 'detached'],
  ] as const)('reports success only once %s', async (_label, step) => {
    const pending = deferred<void>();
    const { calls, runImport } = wireImport({ [step]: pending.promise });
    legacyImport.mockImplementationOnce(async (_input, { onDataReplaced }) => {
      onDataReplaced();
      return { success: true };
    });
    let settled = false;

    const importing = runImport({ sources: ['v0'] }).finally(() => (settled = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(calls).not.toContain('poke-projects');

    pending.resolve();
    await expect(importing).resolves.toEqual({ success: true });
    expect(calls).toContain('poke-projects');
  });

  it('does not hold a committed import back for a registration that stalls', async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const { calls, runImport } = wireImport({ registered: new Promise(() => {}) });
    legacyImport.mockImplementationOnce(async (_input, { onDataReplaced }) => {
      onDataReplaced();
      return { success: true };
    });

    const importing = runImport({ sources: ['v0'] });
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(importing).resolves.toEqual({ success: true });
    expect(calls).toContain('poke-projects');
  });

  it('leaves derived state alone when the import fails', async () => {
    const { calls, runImport } = wireImport();
    const failure = { success: false, error: 'Import failed' };
    legacyImport.mockResolvedValueOnce(failure);

    await expect(runImport({ sources: ['v0'] })).resolves.toEqual(failure);

    expect(calls).toEqual([]);
    expect(applyNativeTheme).not.toHaveBeenCalled();
    expect(setTrayVisible).not.toHaveBeenCalled();
  });
});

const procedures = Object.entries(desktopHostContract as Record<string, { kind?: string }>)
  .filter(([, def]) => def.kind === 'procedure')
  .map(([name]) => name);

describe('desktop host operations wiring (exhaustive over the contract)', () => {
  const account = {
    submitFeedback: async () => {
      calls.push('submitFeedback');
      return { success: true };
    },
  };
  const options = createDesktopWireOptions(
    {} as never,
    { account, github: {} } as never,
    {} as never
  );
  const operations = options.hostOperations as unknown as Record<
    string,
    (input: unknown) => unknown
  >;

  it('covers a non-trivial contract', () => {
    expect(procedures).toContain('showWorkspaceItemInFolder');
    expect(procedures.length).toBeGreaterThan(10);
  });

  it.each(procedures)('%s is wired to the operation of the same name', async (name) => {
    expect(typeof operations[name]).toBe('function');
    calls.length = 0;
    await operations[name]!({ url: 'https://example.test', ref: {}, text: '', filePath: '' });
    expect(calls).toEqual([name]);
  });
});

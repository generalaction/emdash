// Exhaustive over the desktop host contract: the host operations that boot wires into the
// Wire gateway implement every procedure of `desktopHostContract`, and each forwards to the
// app operation of the same name.
//
// The operations object is typed as `DesktopHostControllerOperations`, but its entries are
// optional to TypeScript once spread into the controller, so a missing entry still compiles
// and only fails at call time ("procedure not implemented").
//
// Guards e36bb5d2bd, contract and wiring half: "Show in folder" did nothing because
// `showWorkspaceItemInFolder` was missing from the desktop host contract and from the host
// operations wired into it. Its Result-to-ActionResult mapping in the app operations is not
// tested (this test mocks the app operations).
import { describe, expect, it, vi } from 'vitest';
import { desktopHostContract } from '@core/primitives/desktop-host/api/host-contract';

const calls = vi.hoisted(() => [] as string[]);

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
  createDependencyManagerResolver: () => vi.fn(),
  ensureAgentDependenciesProbed: vi.fn(),
}));
vi.mock('@main/core/terminal-shell/color-env', () => ({ getTerminalColorEnv: vi.fn() }));
vi.mock('@main/core/utils/compensation', () => ({ withCompensation: vi.fn() }));
vi.mock('@main/db/legacy-port/controller', () => ({ legacyPortOperations: {} }));
vi.mock('@main/host/browser/browser-profile-session', () => ({
  setBrowserCorsRelaxationSettings: vi.fn(),
}));
vi.mock('@main/host/browser/browser-webcontents-registry', () => ({
  browserWebContentsRegistry: {},
}));
vi.mock('@main/host/browser/controller', () => ({ browserOperations: {} }));
vi.mock('@main/host/dev-perf/controller-operations', () => ({ createDevPerfOperations: vi.fn() }));
vi.mock('@main/host/file-logger', () => ({ writeRendererLogEntry: vi.fn() }));
vi.mock('@main/host/tray', () => ({ setTrayVisible: vi.fn() }));
vi.mock('@main/host/updates/controller-operations', () => ({ updateOperations: {} }));
vi.mock('@main/host/waitlist/controller-operations', () => ({ waitlistOperations: {} }));
vi.mock('@main/host/window', () => ({ applyNativeTheme: vi.fn() }));
vi.mock('@main/lib/logger', () => ({ log: {} }));
vi.mock('@main/lib/telemetry', () => ({ telemetryService: {} }));

const { createDesktopWireOptions } = await import('./wiring');

const procedures = Object.entries(desktopHostContract as Record<string, { kind?: string }>)
  .filter(([, def]) => def.kind === 'procedure')
  .map(([name]) => name);

describe('desktop host operations wiring (exhaustive over the contract)', () => {
  const options = createDesktopWireOptions(
    {} as never,
    { github: {} } as never,
    { clients: { hostDependencies: {} } } as never
  );
  const operations = options.hostOperations as unknown as Record<
    string,
    (input: unknown) => unknown
  >;

  it('covers a non-trivial contract', () => {
    expect(procedures).toContain('showWorkspaceItemInFolder');
    expect(procedures.length).toBeGreaterThan(10);
  });

  it.each(procedures)('%s is wired to the app operation of the same name', async (name) => {
    expect(typeof operations[name]).toBe('function');
    calls.length = 0;
    await operations[name]!({ url: 'https://example.test', ref: {}, text: '', filePath: '' });
    expect(calls).toEqual([name]);
  });
});

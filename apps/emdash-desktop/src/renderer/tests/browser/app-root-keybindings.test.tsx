import '@emdash/ui/style.css';
import '@renderer/index.css';
import { type ReactNode, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page, userEvent } from 'vitest/browser';
import {
  commandPaletteCommand,
  newProjectCommand,
} from '@core/features/workbench/contributions/commands';
import { windowScope } from '@core/manifests/browser/scope-catalog';
import { detectPlatformContext } from '@core/primitives/keybindings/api';
import { modalStore } from '@core/primitives/modals/react/modal-store';
import type { ViewScopeImpl } from '@core/primitives/view-scopes/api';
import { scopes } from '@core/primitives/view-scopes/browser';
import { App, HAS_SEEN_ONBOARDING } from '@renderer/App';
import { keybindingDispatcher } from '@renderer/lib/keybindings/keybinding-dispatcher';

// The real App shell, onboarding, welcome screen, Workspace composition, dispatcher mount and
// modals. Only the data sources and the Workspace's own content are replaced.
const mocks = vi.hoisted(() => ({
  Passthrough: ({ children }: { children?: ReactNode }) => children,
  isLoading: false,
  getStarted: vi.fn(),
  windowCommand: vi.fn<(commandId: string) => void>(),
}));

vi.mock('@core/features/account/api/browser/useAccount', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAccountSession: () => ({ data: { isSignedIn: false }, isLoading: mocks.isLoading }),
  useAccountSignIn: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@core/features/legacy-port/api/browser/useLegacyPort', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useLegacyPortStatus: () => ({ data: undefined, isLoading: false }),
}));
vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ value: undefined, isLoading: false, update: vi.fn() }),
}));
vi.mock('@renderer/lib/runtime/desktop-wire-client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDesktopWireClient: async () => ({ host: { setMenuKeybindings: async () => {} } }),
}));
vi.mock(
  '@core/features/integrations/api/browser/use-integration-account-events',
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useIntegrationAccountEvents: () => {},
  })
);
vi.mock(
  '@core/features/integrations/contributions/browser/integrations-provider',
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    IntegrationsProvider: mocks.Passthrough,
  })
);
vi.mock('@core/features/terminals/browser/pty/pty-pool-provider', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  TerminalPoolProvider: mocks.Passthrough,
}));
vi.mock('@core/features/workbench/browser/window-controls', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  FramelessTitlebarOverlay: () => null,
}));
vi.mock(
  '@core/features/workbench/contributions/browser/layout-provider',
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    WorkspaceLayoutContextProvider: mocks.Passthrough,
  })
);
vi.mock('@core/services/hosts/browser/recovery-wakeups', () => ({
  HostRecoveryWakeups: () => null,
}));
vi.mock('@renderer/app/app-menu-events', () => ({ AppMenuEvents: () => null }));
vi.mock('@renderer/app/app-shutdown-lifecycle', () => ({ AppShutdownLifecycle: () => null }));
vi.mock('@renderer/lib/layout/provider', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  WorkspaceViewProvider: mocks.Passthrough,
}));
vi.mock('@renderer/lib/providers/feature-flag-override-context', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  FeatureFlagProvider: mocks.Passthrough,
}));
// App reloads the page here, which would end the test run.
vi.mock('@renderer/app/welcome', async (importOriginal) => {
  const { WelcomeScreen } = await importOriginal<typeof import('@renderer/app/welcome')>();
  return { WelcomeScreen: () => <WelcomeScreen onGetStarted={mocks.getStarted} /> };
});

vi.mock('@core/features/workbench/browser/window-scope', () => ({ WindowScope: TestWindowScope }));
vi.mock('@core/features/workbench/browser/sidebar/left-sidebar', () => ({
  LeftSidebar: () => null,
}));
vi.mock('@core/primitives/navigation/browser/navigation-hooks', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useWorkspaceSlots: () => ({
    WrapView: mocks.Passthrough,
    TitlebarSlot: () => null,
    MainPanel: () => <main>Workspace content</main>,
    currentView: 'home',
  }),
  useWorkspaceViewParams: () => ({ params: {} }),
}));
vi.mock('@renderer/lib/keybindings/browser-shortcut-forwarding', () => ({
  BrowserShortcutForwarding: () => null,
}));
vi.mock('@renderer/lib/layout/workspace-layout', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  WorkspaceLayout: ({ mainContent }: { mainContent: ReactNode }) => mainContent,
  WorkspaceContentLayout: ({ mainPanel }: { mainPanel: ReactNode }) => mainPanel,
}));
vi.mock('@renderer/app/legacy-msi-notice', () => ({ LegacyMsiNotice: () => null }));

function TestWindowScope({ children }: { children: ReactNode }) {
  useLayoutEffect(() => {
    const impl = Object.fromEntries(
      windowScope.commands.map(({ id }) => [id, () => ({ execute: () => mocks.windowCommand(id) })])
    ) as unknown as ViewScopeImpl<typeof windowScope>;
    const instance = scopes.instantiate(windowScope(), { impl });
    scopes.activate(instance);
    return () => instance.dispose();
  }, []);
  return children;
}

const MOD = detectPlatformContext().os === 'mac' ? 'Meta' : 'Control';
const pressMod = (key: string) => userEvent.keyboard(`{${MOD}>}${key}{/${MOD}}`);

const openQuitModal = async () => {
  const outcome = modalStore.open('confirmActionModal', {
    title: 'Quit Emdash?',
    description: 'Background services and automations will stop.',
    confirmLabel: 'Quit',
  });
  await expect.element(page.getByRole('button', { name: 'Quit' })).toBeVisible();
  return outcomeOf(outcome);
};

/** Has no ConfirmButton, so `app.confirm` is hidden while it is open. */
const openUnsavedChangesModal = async () => {
  const outcome = modalStore.open('quitUnsavedChangesModal', { count: 1 });
  await expect.element(page.getByRole('button', { name: 'Save All' })).toBeVisible();
  return outcomeOf(outcome);
};

function outcomeOf(outcome: ReturnType<typeof modalStore.open>) {
  const settled = vi.fn();
  void outcome.then(settled);
  return settled;
}

/** Longer than the welcome screen's press animation, after which it gets started. */
const settleWelcomePress = () => new Promise((resolve) => setTimeout(resolve, 250));

const views = {
  loading: async () => {
    mocks.isLoading = true;
    await render(<App />);
  },
  onboarding: async () => {
    await render(<App />);
    await expect.element(page.getByRole('button', { name: 'Sign in with GitHub' })).toBeVisible();
  },
  welcome: async () => {
    await views.onboarding();
    await page.getByRole('button', { name: 'Skip for now' }).click();
    await expect.element(page.getByRole('button', { name: 'Start shipping' })).toBeInTheDocument();
  },
  workspace: async () => {
    localStorage.setItem(HAS_SEEN_ONBOARDING, 'true');
    await render(<App />);
    await expect.element(page.getByText('Workspace content')).toBeVisible();
  },
};
const viewNames = Object.keys(views) as (keyof typeof views)[];
const preWorkspaceViewNames = viewNames.filter((name) => name !== 'workspace');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isLoading = false;
  localStorage.removeItem(HAS_SEEN_ONBOARDING);
});

afterEach(async () => {
  for (const entry of [...modalStore.stack]) modalStore.removeEntry(entry.key);
  await cleanup();
  localStorage.removeItem(HAS_SEEN_ONBOARDING);
  vi.restoreAllMocks();
});

describe.each(viewNames)('modal keys on the %s view', (view) => {
  it('dismisses the modal with Escape', async () => {
    await views[view]();
    const settled = await openQuitModal();

    await userEvent.keyboard('{Escape}');

    expect(modalStore.isOpen).toBe(false);
    await vi.waitFor(() =>
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ success: false }))
    );
  });

  it('confirms the modal with Mod+Enter', async () => {
    await views[view]();
    const settled = await openQuitModal();

    await pressMod('{Enter}');

    expect(modalStore.isOpen).toBe(false);
    await vi.waitFor(() =>
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
    );
    await settleWelcomePress();
    expect(mocks.getStarted).not.toHaveBeenCalled();
    expect(mocks.windowCommand).not.toHaveBeenCalled();
  });

  it('ignores unbound keys', async () => {
    await views[view]();
    await openQuitModal();

    await pressMod('j');

    expect(modalStore.isOpen).toBe(true);
  });

  it('attaches the dispatcher exactly once', async () => {
    const attach = vi.spyOn(keybindingDispatcher, 'attach');
    await views[view]();
    expect(attach).toHaveBeenCalledTimes(1);
  });
});

it.each(preWorkspaceViewNames)('leaves workspace shortcuts alone on the %s view', async (view) => {
  await views[view]();

  for (const key of ['n', 'k', 'w', ',', 'b']) {
    const event = new KeyboardEvent('keydown', {
      key,
      code: key === ',' ? 'Comma' : `Key${key.toUpperCase()}`,
      metaKey: MOD === 'Meta',
      ctrlKey: MOD === 'Control',
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented, key).toBe(false);
  }

  expect(modalStore.isOpen).toBe(false);
});

it('runs each workspace shortcut once, and none behind a modal', async () => {
  await views.workspace();

  await pressMod('k');
  expect(mocks.windowCommand.mock.calls).toEqual([[commandPaletteCommand.id]]);

  await openQuitModal();
  await pressMod('k');
  expect(mocks.windowCommand).toHaveBeenCalledTimes(1);

  await userEvent.keyboard('{Escape}');
  await vi.waitFor(() => expect(modalStore.stack).toHaveLength(0));
  await pressMod('{Shift>}N{/Shift}');
  expect(mocks.windowCommand.mock.calls).toEqual([
    [commandPaletteCommand.id],
    [newProjectCommand.id],
  ]);
});

describe('welcome screen Mod+Enter', () => {
  it('starts shipping when no modal is open', async () => {
    await views.welcome();

    await pressMod('{Enter}');

    await vi.waitFor(() => expect(mocks.getStarted).toHaveBeenCalledTimes(1));
  });

  it('does not start shipping behind a modal that has nothing to confirm', async () => {
    await views.welcome();
    await openUnsavedChangesModal();

    await pressMod('{Enter}');

    await settleWelcomePress();
    expect(mocks.getStarted).not.toHaveBeenCalled();
  });

  it('does not start shipping while the chord that confirmed a modal is held', async () => {
    await views.welcome();
    await openQuitModal();
    await pressMod('{Enter}');
    await vi.waitFor(() => expect(modalStore.stack).toHaveLength(0));

    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        metaKey: MOD === 'Meta',
        ctrlKey: MOD === 'Control',
        repeat: true,
        cancelable: true,
      })
    );

    await settleWelcomePress();
    expect(mocks.getStarted).not.toHaveBeenCalled();
  });
});

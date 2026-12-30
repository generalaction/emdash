// @vitest-environment jsdom

import fc from 'fast-check';
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, HAS_SEEN_ONBOARDING } from './App';

// Law for the app shell's onboarding gate, over any interleaving of the account-session and
// legacy-import status queries resolving and refetching, "Settings" menu commands and finishing
// onboarding:
// - once the queries first resolve, the onboarding step list is fixed for the rest of
//   onboarding: later refetches (signing in, an import finishing) never add, drop or reorder
//   steps, so the active step is never unmounted;
// - while onboarding still has steps, the app.settings menu command is refused (returns false)
//   and the view stays on onboarding; otherwise it opens the workspace.
//
// Guards:
// - d76b23c1ed: a refetch mid-onboarding (e.g. after the import finished) shrank the step list,
//   unmounting the active step and crashing or reloading onboarding.
// - 7286d276bc (PR#1876), App.tsx part: the Settings menu item jumped out of onboarding into the
//   workspace. AppMenuEvents is mocked here, so its "skip navigate on false" half is not covered.

type Session = { isSignedIn: boolean };
type Legacy = { hasImportSources: boolean; portStatus: string | null };
type Query<T> = { data: T | undefined; isLoading: boolean };

const h = vi.hoisted(() => ({
  session: { data: undefined, isLoading: true } as { data: unknown; isLoading: boolean },
  legacy: { data: undefined, isLoading: true } as { data: unknown; isLoading: boolean },
  listeners: new Set<() => void>(),
  onOpenSettings: undefined as undefined | (() => boolean | void),
  onComplete: undefined as undefined | (() => void),
  passthrough: ({ children }: { children?: React.ReactNode }) => children ?? null,
  useQuery: null as unknown as (which: 'session' | 'legacy') => {
    data: unknown;
    isLoading: boolean;
  },
}));

h.useQuery = (which) =>
  useSyncExternalStore(
    (listener) => {
      h.listeners.add(listener);
      return () => h.listeners.delete(listener);
    },
    () => h[which]
  );

vi.mock('@emdash/ui/react/primitives', () => ({ Tooltip: { Provider: h.passthrough } }));
vi.mock('@tanstack/react-query', () => ({ QueryClientProvider: h.passthrough }));
vi.mock('@core/features/account/api/browser/useAccount', () => ({
  useAccountSession: () => h.useQuery('session'),
}));
vi.mock('@core/features/legacy-port/api/browser/useLegacyPort', () => ({
  useLegacyPortStatus: () => h.useQuery('legacy'),
}));
vi.mock('@core/features/integrations/api/browser/use-integration-account-events', () => ({
  useIntegrationAccountEvents: () => {},
}));
vi.mock('@core/features/integrations/contributions/browser/integrations-provider', () => ({
  IntegrationsProvider: h.passthrough,
}));
vi.mock('@core/features/terminals/browser/pty/pty-pool-provider', () => ({
  TerminalPoolProvider: h.passthrough,
}));
vi.mock('@core/features/workbench/api/browser/open-external-link', () => ({
  confirmOpenExternalLink: () => {},
}));
vi.mock('@core/features/workbench/browser/onboarding/onboarding', () => ({
  Onboarding: ({ steps, onComplete }: { steps: string[]; onComplete: () => void }) => {
    h.onComplete = onComplete;
    return createElement('div', { 'data-view': 'onboarding', 'data-steps': steps.join(',') });
  },
}));
vi.mock('@core/features/workbench/browser/window-controls', () => ({
  FramelessTitlebarOverlay: () => null,
}));
vi.mock('@core/features/workbench/contributions/browser/layout-provider', () => ({
  WorkspaceLayoutContextProvider: h.passthrough,
}));
vi.mock('@core/primitives/external-links/browser', () => ({ ExternalLinkProvider: h.passthrough }));
vi.mock('@core/primitives/query/browser/query-client', () => ({ queryClient: {} }));
vi.mock('@core/services/hosts/browser/recovery-wakeups', () => ({
  HostRecoveryWakeups: () => null,
}));
vi.mock('@renderer/lib/boot/splash-gate', () => ({ reportAppQueriesSettled: () => {} }));
vi.mock('./app/app-menu-events', () => ({
  AppMenuEvents: ({ onOpenSettings }: { onOpenSettings?: () => boolean | void }) => {
    h.onOpenSettings = onOpenSettings;
    return null;
  },
}));
vi.mock('./app/app-shutdown-lifecycle', () => ({ AppShutdownLifecycle: () => null }));
vi.mock('./app/welcome', () => ({
  WelcomeScreen: () => createElement('div', { 'data-view': 'welcome' }),
}));
vi.mock('./app/workspace', () => ({
  Workspace: () => createElement('div', { 'data-view': 'workspace' }),
}));
vi.mock('./lib/keybindings/keybinding-dispatcher-mount', () => ({
  KeybindingDispatcherMount: () => null,
}));
vi.mock('./lib/layout/provider', () => ({ WorkspaceViewProvider: h.passthrough }));
vi.mock('./lib/modal/modal-renderer', () => ({ ModalRenderer: () => null }));
vi.mock('./lib/providers/feature-flag-override-context', () => ({
  FeatureFlagProvider: h.passthrough,
}));
vi.mock('./lib/providers/theme-provider', () => ({ ThemeProvider: h.passthrough }));

// ── Model ────────────────────────────────────────────────────────────────────────────────

interface Model {
  view: 'onboarding' | 'welcome' | 'workspace';
  steps: string[] | null;
  session: Query<Session>;
  legacy: Query<Legacy>;
}

interface Real {
  container: HTMLElement;
}

function stepsFor(session: Session | undefined, legacy: Legacy | undefined): string[] {
  const steps: string[] = [];
  if (!session?.isSignedIn) steps.push('sign-in');
  if (legacy?.hasImportSources && !legacy.portStatus) steps.push('import');
  return steps;
}

function settle(model: Model) {
  // The step list is computed once, when both queries have first resolved during onboarding.
  if (
    model.view === 'onboarding' &&
    model.steps === null &&
    !model.session.isLoading &&
    !model.legacy.isLoading
  ) {
    model.steps = stepsFor(model.session.data, model.legacy.data);
  }
}

function expectAgreement(model: Model, real: Real) {
  const shown = real.container.querySelector('[data-view]');
  const loading = model.session.isLoading || model.legacy.isLoading;
  if (loading || (model.view === 'onboarding' && model.steps === null)) {
    expect(shown).toBeNull();
    return;
  }
  if (model.view === 'onboarding' && model.steps && model.steps.length > 0) {
    expect(shown?.getAttribute('data-view')).toBe('onboarding');
    expect(shown?.getAttribute('data-steps')).toBe(model.steps.join(','));
    return;
  }
  const view = model.view === 'onboarding' ? 'workspace' : model.view;
  expect(shown?.getAttribute('data-view')).toBe(view);
}

function publish(model: Model) {
  h.session = { ...model.session };
  h.legacy = { ...model.legacy };
  for (const listener of [...h.listeners]) listener();
}

class SetSession implements fc.Command<Model, Real> {
  constructor(readonly data: Session | undefined) {}
  check() {
    return true;
  }
  run(model: Model, real: Real) {
    model.session = { data: this.data, isLoading: false };
    act(() => publish(model));
    settle(model);
    expectAgreement(model, real);
  }
  toString() {
    return `session(${JSON.stringify(this.data)})`;
  }
}

class SetLegacy implements fc.Command<Model, Real> {
  constructor(readonly data: Legacy | undefined) {}
  check() {
    return true;
  }
  run(model: Model, real: Real) {
    model.legacy = { data: this.data, isLoading: false };
    act(() => publish(model));
    settle(model);
    expectAgreement(model, real);
  }
  toString() {
    return `legacy(${JSON.stringify(this.data)})`;
  }
}

class MenuSettings implements fc.Command<Model, Real> {
  check() {
    return true;
  }
  run(model: Model, real: Real) {
    let result: boolean | void = undefined;
    act(() => {
      result = h.onOpenSettings?.();
    });
    const blocked = model.view === 'onboarding' && (model.steps?.length ?? 0) > 0;
    expect(result).toBe(!blocked);
    if (!blocked) model.view = 'workspace';
    expectAgreement(model, real);
  }
  toString() {
    return 'menu(app.settings)';
  }
}

class FinishOnboarding implements fc.Command<Model, Real> {
  check(model: Model) {
    return model.view === 'onboarding' && (model.steps?.length ?? 0) > 0;
  }
  run(model: Model, real: Real) {
    act(() => h.onComplete?.());
    model.view = 'welcome';
    expectAgreement(model, real);
  }
  toString() {
    return 'finishOnboarding';
  }
}

const session = fc.option(fc.record({ isSignedIn: fc.boolean() }), { nil: undefined, freq: 6 });
const legacy = fc.option(
  fc.record({
    hasImportSources: fc.boolean(),
    portStatus: fc.constantFrom(null, null, 'completed'),
  }),
  { nil: undefined, freq: 6 }
);

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  localStorage.clear();
});

// Each run mounts React trees; at high run counts this exceeds Vitest's default timeout.
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = {
  interruptAfterTimeLimit: Math.floor(timeout * 0.8),
  markInterruptAsFailure: true,
};

describe('App onboarding gate', () => {
  it(
    'freezes the onboarding steps and refuses Settings while steps remain',
    () => {
      fc.assert(
        fc.property(
          fc.commands(
            [
              session.map((d) => new SetSession(d)),
              legacy.map((d) => new SetLegacy(d)),
              fc.constant(new MenuSettings()),
              fc.constant(new FinishOnboarding()),
            ],
            { maxCommands: 10 }
          ),
          (cmds) => {
            localStorage.removeItem(HAS_SEEN_ONBOARDING);
            h.session = { data: undefined, isLoading: true };
            h.legacy = { data: undefined, isLoading: true };
            h.onOpenSettings = undefined;
            h.onComplete = undefined;
            container = document.createElement('div');
            document.body.appendChild(container);
            root = createRoot(container);
            act(() => root?.render(createElement(App)));
            const model: Model = {
              view: 'onboarding',
              steps: null,
              session: { data: undefined, isLoading: true },
              legacy: { data: undefined, isLoading: true },
            };
            try {
              fc.modelRun(() => ({ model, real: { container: container as HTMLElement } }), cmds);
            } finally {
              act(() => root?.unmount());
              root = null;
              container.remove();
              container = null;
            }
          }
        ),
        interrupt
      );
    },
    timeout
  );
});

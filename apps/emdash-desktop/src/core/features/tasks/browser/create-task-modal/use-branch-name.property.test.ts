/**
 * Property: the generated task branch name is never shown with a prefix that is not yet
 * known, and once the prefix is known it is exactly the task name under that prefix.
 *
 * Model-based (`fc.commands`) over the real `useBranchName` hook rendered with React into
 * jsdom. The project settings page is a record the commands drive through its life cycle:
 * a load starts, succeeds with or without a branch-prefix override, fails, or a retry starts
 * while the old error is still set. The user may type a branch name, or switch project
 * (`resetKey`). Callers that never use the generated name pass `unused`.
 *
 * Law, after every command (u = a user-typed name since the last project switch):
 *  - u set → the name is u and nothing is pending;
 *  - else the override is unknown — settings not loaded and (a load is in flight or no
 *    error yet), and the caller uses the name → `branchPrefixPending` and the name is empty;
 *  - else → not pending and the name is the task name under the effective prefix (the
 *    project override when loaded, else the app prefix), from a hand-written table.
 *
 * Guards:
 *  - d57308bfd6 a task could be created with the app prefix before the project settings
 *    (which may override it) had loaded. `use-branch-name.ts` half only (the name is pending);
 *    its other half, the form not being valid while pending (`use-workspace-config.ts`), is
 *    not tested here;
 *  - 35a9217099 the branch field showed the app-prefixed name first, then switched to the
 *    project prefix;
 *  - 94bc25294b a settings retry (old error still set while loading) dropped the pending
 *    state and showed the app prefix;
 *  - d87a748c4b the automation form, which never uses the generated name, still waited for
 *    the project prefix (pending, no name) while the project settings loaded.
 */
import fc from 'fast-check';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, vi } from 'vitest';
import type { BranchNameState } from './use-branch-name';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Written out by hand rather than computed with the resolvers the hook calls. The app prefix
// is 'app' and the task is named 'Fix login'; an empty override means no prefix. Overrides are
// generated already normalized, as the settings store writes them.
const EXPECTED_NAME: Record<string, string> = {
  proj: 'proj/Fix login',
  'team/x': 'team/x/Fix login',
  '': 'Fix login',
};

vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ value: { branchPrefix: 'app', appendRandomBranchSuffix: false } }),
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => undefined,
}));

const settings = vi.hoisted(() => ({
  durable: null as { gitIdentity: { stored: { branchPrefix?: string } } } | null,
  error: undefined as string | undefined,
  loading: false,
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectSettingsStore: () => ({
    durableDomains: settings.durable,
    pageData: { error: settings.error, loading: settings.loading },
  }),
}));

const { useBranchName } = await import('./use-branch-name');

type Model = { userValue: string | undefined; resetKey: number; unused: boolean };
type Real = { latest: () => BranchNameState; render(): Promise<void>; props: { resetKey: number } };

function fail(message: string): never {
  throw new Error(message);
}

function checkLaw(m: Model, r: Real, step: string): void {
  const state = r.latest();
  if (m.userValue !== undefined) {
    if (state.branchName !== m.userValue || state.branchPrefixPending) {
      fail(`${step}: typed name not kept (${JSON.stringify(state)})`);
    }
    return;
  }
  const unknown = settings.durable === null && (settings.loading || !settings.error);
  if (unknown && !m.unused) {
    if (!state.branchPrefixPending || state.branchName !== '') {
      fail(
        `${step}: prefix unknown but name ${JSON.stringify(state.branchName)} shown, pending=${state.branchPrefixPending}`
      );
    }
    return;
  }
  const override = settings.durable?.gitIdentity.stored.branchPrefix;
  const expected = override === undefined ? 'app/Fix login' : EXPECTED_NAME[override];
  if (state.branchPrefixPending || state.branchName !== expected) {
    fail(`${step}: expected ${JSON.stringify(expected)} not pending, got ${JSON.stringify(state)}`);
  }
}

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  check = (_m: Readonly<Model>) => true;
  abstract apply(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    await this.apply(m, r);
    await r.render();
    checkLaw(m, r, this.toString());
  }
  abstract toString(): string;
}

class LoadStarts extends Cmd {
  async apply() {
    settings.loading = true;
  }
  toString = () => 'settingsLoadStarts';
}
class LoadSucceeds extends Cmd {
  constructor(readonly prefix: string | undefined) {
    super();
  }
  async apply() {
    settings.loading = false;
    settings.error = undefined;
    settings.durable = {
      gitIdentity: { stored: this.prefix === undefined ? {} : { branchPrefix: this.prefix } },
    };
  }
  toString = () => `settingsLoaded(${JSON.stringify(this.prefix)})`;
}
class LoadFails extends Cmd {
  async apply() {
    settings.loading = false;
    settings.error = 'Request failed';
  }
  toString = () => 'settingsLoadFails';
}
class UserTypes extends Cmd {
  constructor(readonly value: string) {
    super();
  }
  async apply(m: Model, r: Real) {
    m.userValue = this.value;
    await act(async () => r.latest().setBranchName(this.value));
  }
  toString = () => `userTypes(${this.value})`;
}
class SwitchProject extends Cmd {
  async apply(m: Model, r: Real) {
    m.userValue = undefined;
    m.resetKey += 1;
    r.props.resetKey = m.resetKey;
    // The new project's settings start unknown.
    settings.durable = null;
    settings.error = undefined;
    settings.loading = true;
  }
  toString = () => 'switchProject';
}

const commands = [
  fc.constant(new LoadStarts()),
  fc.constant(new LoadStarts()),
  fc.constantFrom(undefined, 'proj', '', 'team/x').map((p) => new LoadSucceeds(p)),
  fc.constant(new LoadFails()),
  fc.constant(new LoadFails()),
  fc.constantFrom('my-branch', 'feature/x').map((v) => new UserTypes(v)),
  fc.constant(new SwitchProject()),
];

// Slow at FC_NUM_RUNS=2000, so the timeout follows the run count (agents/workflows/testing.md).
const TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe('useBranchName (property)', () => {
  it(
    'never shows a name with an unknown prefix, and shows the resolved one once known',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.boolean(),
          fc.commands(commands, { maxCommands: 12 }),
          async (unused, cmds) => {
            settings.durable = null;
            settings.error = undefined;
            settings.loading = true;
            const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
            vi.stubGlobal('window', dom.window);
            vi.stubGlobal('document', dom.window.document);
            const root = createRoot(dom.window.document.getElementById('root') as HTMLDivElement);
            const props = { resetKey: 0 };
            let latest: BranchNameState | undefined;
            function Probe() {
              latest = useBranchName({
                taskName: 'Fix login',
                projectId: 'project-1',
                resetKey: props.resetKey,
                unused,
              });
              return null;
            }
            const real: Real = {
              latest: () => latest!,
              props,
              render: () =>
                act(async () => {
                  root.render(React.createElement(Probe));
                }),
            };
            const model: Model = { userValue: undefined, resetKey: 0, unused };
            try {
              await real.render();
              checkLaw(model, real, 'open');
              await fc.asyncModelRun(() => ({ model, real }), cmds);
            } finally {
              act(() => root.unmount());
              vi.unstubAllGlobals();
              dom.window.close();
            }
          }
        ),
        { interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8), markInterruptAsFailure: true }
      );
    },
    TIMEOUT_MS
  );
});

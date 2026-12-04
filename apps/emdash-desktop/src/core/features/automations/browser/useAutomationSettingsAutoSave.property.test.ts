/**
 * Property: the automation settings auto-save writes only because of a user action, and
 * what is stored ends up equal to what the form shows (or a save error is shown).
 *
 * Model-based (`fc.commands`) over the real `useAutomationSettingsAutoSave` hook, rendered
 * with React into jsdom. The form state (`useAutomationFormState`) is replaced by a plain
 * record so that "data loading" can be driven explicitly: the generated branch name that
 * automations never use changes as the project prefix loads, and `canSave` goes false and
 * true as agents / settings / git context load. The update mutation is a FIFO queue the
 * commands resolve or reject one by one, the order in which the main process applies them
 * (per-automation mutex).
 *
 * Commands: user edits through the wrapped setters (provider, auto-approve, branch), typing
 * in the prompt, leaving the prompt (blur), picking a schedule, loading events, and answers
 * to pending saves. Schedules are valid cron expressions.
 *
 * Laws:
 *  L1 every write is caused by a user action: after every command, #update calls ≤ #user
 *     actions (edits, blurs, schedule picks); with no user action there is no write;
 *  L3 leaving the prompt while the latest full-form save has failed (its error shown) and
 *     the form is saveable sends the form again;
 *  L4 picking a valid schedule sends one trigger-only save at once, even while the form
 *     cannot be saved for another reason;
 *  L2 after the user leaves the form in a saveable state (canSave, all saves answered,
 *     prompt left once more), the stored automation equals the form's provider,
 *     auto-approve, branch, prompt and schedule — unless the latest save failed and its
 *     error is shown. The provider may differ only while the shown one is the one the
 *     latest load set.
 *
 * Guards:
 *  - ac576a09ec (#3579) opening an automation rewrote it without any edit once loaded
 *    data changed the resolved form (provider, repository workspace, push choice). Its hook
 *    half, in `useAutomationSettingsAutoSave.ts`;
 *  - e815420e22 (#3579) after a failed save, leaving the prompt no longer retried, so the
 *    edit was lost when the sheet closed. Its retry half;
 *  - 9f3dda359a (#3359) a schedule change made while the form was invalid for another
 *    reason (a branch conflict) was never saved.
 */
import fc from 'fast-check';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, vi } from 'vitest';
import type { Automation } from '@core/primitives/automations/api';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Fields = {
  provider: string;
  autoApprove: boolean;
  branch: string;
  prompt: string;
  cron: string;
};

const form = vi.hoisted(() => ({
  f: {} as {
    provider: string;
    autoApprove: boolean;
    branch: string;
    prompt: string;
    cron: string;
    branchName: string;
    canSave: boolean;
  },
}));

type Pending = {
  input: { patch: Record<string, unknown> };
  resolve(): void;
  reject(error: Error): void;
};
const server = vi.hoisted(() => ({
  pending: [] as Pending[],
  calls: 0,
  lastSettledFailed: false,
  lastFailedWasFull: false,
  lastCallSettled: true,
}));

vi.mock('./use-automations', () => ({
  useUpdateAutomation: () => ({
    mutateAsync: (input: Pending['input']) => {
      server.calls += 1;
      server.lastCallSettled = false;
      const promise = new Promise<void>((resolve, reject) => {
        server.pending.push({ input, resolve, reject });
      });
      // The hook fires some saves with `void`; keep their rejections from failing the run.
      promise.catch(() => {});
      return promise;
    },
    // react-query: the mutation's error belongs to the most recent mutate call.
    error: server.lastCallSettled && server.lastSettledFailed ? new Error('save failed') : null,
    isPending: !server.lastCallSettled,
  }),
  useAutomationTargetAvailability: () => ({ data: { available: true } }),
}));

vi.mock('./useAutomationFormState', () => ({
  useAutomationFormState: () => {
    const f = form.f;
    const resolvedConfig = {
      workspace: { kind: 'new-worktree' },
      git: {
        kind: 'create-branch',
        branchName: f.branchName,
        fromBranch: { type: 'local', branch: f.branch },
      },
    };
    return {
      effectiveProjectId: 'project-1',
      prompt: f.prompt,
      provider: f.provider,
      model: undefined,
      triggerConfig: { expr: f.cron.trim(), tz: 'UTC' },
      cronTz: 'UTC',
      canSave: f.canSave && f.prompt.trim().length > 0,
      saveBlockedReason: undefined,
      name: 'Nightly',
      setProjectId: () => {},
      workspaceConfig: {
        resolvedConfig,
        setMode: () => {},
        setPresetId: () => {},
        setSelectedWorkspaceId: () => {},
        branchSelection: {
          setSelectedBranch: (b: { branch: string }) => (f.branch = b.branch),
          setPushBranch: () => {},
          setCreateBranchAndWorktree: () => {},
        },
      },
      initialConversation: {
        autoApprove: f.autoApprove,
        useChatUi: false,
        options: {},
        setProvider: (p: string) => (f.provider = p),
        setModel: () => {},
        setAutoApprove: (v: boolean) => (f.autoApprove = v),
        setUseChatUi: () => {},
        setOption: () => {},
      },
      buildTaskConfig: () => ({ workspaceConfig: resolvedConfig }),
      buildConversationConfig: () => ({
        prompt: f.prompt.trim(),
        provider: f.provider,
        autoApprove: f.autoApprove,
        type: 'pty',
      }),
      setCronExpr: (expr: string) => (f.cron = expr),
    };
  },
}));

const { useAutomationSettingsAutoSave } = await import('./useAutomationSettingsAutoSave');

const INITIAL: Fields = {
  provider: 'claude',
  autoApprove: false,
  branch: 'main',
  prompt: 'Run the nightly checks',
  cron: '0 3 * * *',
};

type Model = {
  userActions: number;
  stored: Fields;
  /** The provider the latest load set, or null before any load. */
  loadedProvider: string | null;
};
type Real = {
  root: Root;
  latest: () => ReturnType<typeof useAutomationSettingsAutoSave>;
  render(): Promise<void>;
};

function applyPatch(stored: Fields, patch: Record<string, unknown>): void {
  const trigger = patch.triggerConfig as { expr: string } | undefined;
  if (trigger) stored.cron = trigger.expr;
  const conversation = patch.conversationConfig as
    | { prompt: string; provider: string; autoApprove: boolean }
    | undefined;
  if (conversation) {
    stored.prompt = conversation.prompt;
    stored.provider = conversation.provider;
    stored.autoApprove = conversation.autoApprove;
  }
  const task = patch.taskConfig as
    | { workspaceConfig: { git: { fromBranch: { branch: string } } } }
    | undefined;
  if (task) stored.branch = task.workspaceConfig.git.fromBranch.branch;
}

async function answerOldest(m: Model, r: Real, ok: boolean): Promise<void> {
  const next = server.pending.shift();
  if (!next) return;
  await act(async () => {
    if (ok) {
      applyPatch(m.stored, next.input.patch);
      next.resolve();
    } else {
      next.reject(new Error('runtime unavailable'));
    }
  });
  server.lastCallSettled = server.pending.length === 0;
  server.lastSettledFailed = !ok;
  server.lastFailedWasFull = !ok && 'conversationConfig' in next.input.patch;
  await r.render();
}

function checkL1(m: Model): void {
  if (server.calls > m.userActions) {
    throw new Error(`L1: ${server.calls} writes for ${m.userActions} user actions`);
  }
}

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  abstract act(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    await this.act(m, r);
    await r.render();
    checkL1(m);
  }
  abstract toString(): string;
}

class EditProvider extends Cmd {
  constructor(readonly value: string) {
    super();
  }
  async act(m: Model, r: Real) {
    m.userActions += 1;
    await act(async () =>
      r.latest().formState.initialConversation.setProvider(this.value as never)
    );
  }
  toString = () => `setProvider(${this.value})`;
}
class EditAutoApprove extends Cmd {
  constructor(readonly value: boolean) {
    super();
  }
  async act(m: Model, r: Real) {
    m.userActions += 1;
    await act(async () => r.latest().formState.initialConversation.setAutoApprove(this.value));
  }
  toString = () => `setAutoApprove(${this.value})`;
}
class EditBranch extends Cmd {
  constructor(readonly value: string) {
    super();
  }
  async act(m: Model, r: Real) {
    m.userActions += 1;
    await act(async () =>
      r.latest().formState.workspaceConfig.branchSelection.setSelectedBranch({
        type: 'local',
        branch: this.value,
      } as never)
    );
  }
  toString = () => `setSelectedBranch(${this.value})`;
}
class TypePrompt extends Cmd {
  constructor(readonly value: string) {
    super();
  }
  async act() {
    form.f.prompt = this.value;
  }
  toString = () => `typePrompt(${JSON.stringify(this.value)})`;
}
async function blur(m: Model, r: Real): Promise<void> {
  m.userActions += 1;
  const retryDue =
    server.lastCallSettled &&
    server.lastSettledFailed &&
    server.lastFailedWasFull &&
    form.f.canSave &&
    form.f.prompt.trim().length > 0;
  const before = server.calls;
  await act(async () => r.latest().handlePromptBlur());
  if (retryDue && server.calls === before) {
    throw new Error('L3: leaving the prompt after a failed save did not retry it');
  }
}

class BlurPrompt extends Cmd {
  async act(m: Model, r: Real) {
    await blur(m, r);
  }
  toString = () => 'blurPrompt';
}
class PickSchedule extends Cmd {
  constructor(readonly expr: string) {
    super();
  }
  async act(m: Model, r: Real) {
    m.userActions += 1;
    const before = server.calls;
    await act(async () => r.latest().setCronExpr(this.expr));
    // L4: a valid schedule is written at once, on its own, whatever else blocks the form.
    const sent = server.pending.at(-1)?.input.patch;
    if (
      server.calls !== before + 1 ||
      JSON.stringify(Object.keys(sent ?? {})) !== '["triggerConfig"]'
    ) {
      throw new Error('L4: picking a schedule did not send a trigger-only save');
    }
  }
  toString = () => `setCronExpr(${this.expr})`;
}
class LoadBranchName extends Cmd {
  constructor(readonly value: string) {
    super();
  }
  async act() {
    form.f.branchName = this.value;
  }
  toString = () => `load:branchName(${this.value})`;
}
class LoadProvider extends Cmd {
  constructor(readonly value: string) {
    super();
  }
  async act(m: Model) {
    // The agents load and the form resolves a different provider than the stored one.
    form.f.provider = this.value;
    m.loadedProvider = this.value;
  }
  toString = () => `load:provider(${this.value})`;
}
class LoadCanSave extends Cmd {
  constructor(readonly value: boolean) {
    super();
  }
  async act() {
    form.f.canSave = this.value;
  }
  toString = () => `load:canSave(${this.value})`;
}
class Answer extends Cmd {
  constructor(readonly ok: boolean) {
    super();
  }
  check = () => server.pending.length > 0;
  async act(m: Model, r: Real) {
    await answerOldest(m, r, this.ok);
  }
  toString = () => (this.ok ? 'saveSucceeds' : 'saveFails');
}

const commands = [
  fc.constantFrom('claude', 'codex', 'gemini').map((v) => new EditProvider(v)),
  fc.constantFrom('claude', 'codex', 'gemini').map((v) => new EditProvider(v)),
  fc.boolean().map((v) => new EditAutoApprove(v)),
  fc.constantFrom('main', 'develop', 'release').map((v) => new EditBranch(v)),
  fc.constantFrom('Run the nightly checks', 'Check deps', '  ', '').map((v) => new TypePrompt(v)),
  fc.constant(new BlurPrompt()),
  fc.constantFrom('0 3 * * *', '30 9 * * 1', '0 0 1 * *').map((v) => new PickSchedule(v)),
  fc.constantFrom('app/nightly', 'proj/nightly', 'nightly').map((v) => new LoadBranchName(v)),
  fc.boolean().map((v) => new LoadCanSave(v)),
  fc.constantFrom('claude', 'codex').map((v) => new LoadProvider(v)),
  fc.constantFrom('claude', 'codex').map((v) => new LoadProvider(v)),
  fc.boolean().map((v) => new Answer(v)),
  fc.boolean().map((v) => new Answer(v)),
];

// Slow at FC_NUM_RUNS=2000, so the timeout follows the run count (agents/workflows/testing.md).
const TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe('useAutomationSettingsAutoSave (property)', () => {
  it(
    'writes only on user actions and converges to what the form shows',
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.commands(commands, { maxCommands: 20 }), async (cmds) => {
          form.f = { ...INITIAL, branchName: 'app/nightly', canSave: true };
          server.pending = [];
          server.calls = 0;
          server.lastSettledFailed = false;
          server.lastFailedWasFull = false;
          server.lastCallSettled = true;
          const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
          vi.stubGlobal('window', dom.window);
          vi.stubGlobal('document', dom.window.document);
          const root = createRoot(dom.window.document.getElementById('root') as HTMLDivElement);
          let latest: ReturnType<typeof useAutomationSettingsAutoSave> | undefined;
          const automation = {
            id: 'automation-1',
            name: 'Nightly',
            conversationConfig: { prompt: INITIAL.prompt },
          } as Automation;
          function Probe() {
            latest = useAutomationSettingsAutoSave(automation);
            return null;
          }
          const real: Real = {
            root,
            latest: () => latest!,
            render: () =>
              act(async () => {
                root.render(React.createElement(Probe));
              }),
          };
          const model: Model = { userActions: 0, stored: { ...INITIAL }, loadedProvider: null };
          try {
            await real.render();
            await fc.asyncModelRun(() => ({ model, real }), cmds);

            // The user makes the form saveable, every save is answered, and the prompt is
            // left once more (the documented retry of a failed save).
            if (!form.f.prompt.trim()) form.f.prompt = 'Run the nightly checks';
            form.f.canSave = true;
            await real.render();
            while (server.pending.length) await answerOldest(model, real, true);
            await blur(model, real);
            await real.render();
            while (server.pending.length) await answerOldest(model, real, true);

            const shown: Fields = {
              provider: form.f.provider,
              autoApprove: form.f.autoApprove,
              branch: form.f.branch,
              prompt: form.f.prompt.trim(),
              cron: form.f.cron,
            };
            if (!real.latest().saveError) {
              // A provider that loading set is shown and saved with the next edit, never on
              // its own (ac576a09ec), so it may differ from the stored one while it is shown;
              // a provider the user picked must be stored.
              const stored =
                model.loadedProvider === shown.provider
                  ? { ...model.stored, provider: shown.provider }
                  : model.stored;
              if (JSON.stringify(stored) !== JSON.stringify(shown)) {
                throw new Error(
                  `L2: stored ${JSON.stringify(stored)} but the form shows ${JSON.stringify(shown)}`
                );
              }
            }
          } finally {
            act(() => root.unmount());
            vi.unstubAllGlobals();
            dom.window.close();
          }
        }),
        { interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8), markInterruptAsFailure: true }
      );
    },
    TIMEOUT_MS
  );
});

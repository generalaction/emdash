/**
 * Law: for every interleaving of activate / script completion / deactivate over several
 * workspaces, each with its own lifecycle config, the activation plane runs scripts in
 * the documented order and only when allowed:
 *  - `activate()` resolves only after the workspace's prepare script settled, so nothing
 *    that waits on activation (the agent session) starts against a half-prepared tree;
 *  - setup and run start only after prepare settled, whether or not setup is configured
 *    and allowed to run; run starts only after setup succeeded;
 *  - run never starts unless the workspace's auto-run toggle allows it;
 *  - every script runs in its own workspace with its own workspace's command;
 *  - deactivate cancels in-flight scripts before teardown runs, and reports a failing
 *    teardown with its message;
 *  - and the scripts that are allowed do run: once quiet, an active workspace has started
 *    its prepare, is activated once prepare settled (whatever its outcome), has started
 *    setup once activated (if auto-run allows), and has started run once setup succeeded
 *    (or had nothing to wait on and auto-run allows); each at most once per activation.
 *
 * Guards:
 *  - ba6bbe0d7d: provisioning started the run script (dev servers) unasked.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { WorkspaceActivationManager, type ActivationLifecycleConfig } from './activation';
import type { WorkspaceScriptRunInput, WorkspaceScriptRunOutcome } from './scripts-plane';

// A macrotask runs only once the microtask queue is empty, so waiting for one drains every
// pending microtask, however long the chain (captured before any fake timers are installed).
const realSetImmediate = globalThis.setImmediate;
const drainMicrotasks = () => new Promise<void>((resolve) => realSetImmediate(() => resolve()));

const TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

type Script = 'prepare' | 'setup' | 'run' | 'teardown';
const WORKSPACES = ['w0', 'w1', 'w2'] as const;
type Ws = (typeof WORKSPACES)[number];

type WsConfig = {
  prepare: boolean;
  setup: boolean;
  run: boolean;
  teardown: boolean;
  autoRunSetup: boolean;
  autoRunRun: boolean;
  teardownFails: boolean;
};

const wsConfigArb: fc.Arbitrary<WsConfig> = fc.record({
  prepare: fc.boolean(),
  setup: fc.boolean(),
  run: fc.boolean(),
  teardown: fc.boolean(),
  autoRunSetup: fc.boolean(),
  autoRunRun: fc.boolean(),
  teardownFails: fc.boolean(),
});

const pathOf = (ws: Ws) => `/workspaces/${ws}`;
const commandOf = (ws: Ws, script: Script) => `${script}-of-${ws}`;
const teardownMessage = (ws: Ws) => `teardown of ${ws} exited 1\nstderr: boom ${ws}`;

type Pending = {
  ws: Ws;
  script: Script;
  resolve: (outcome: WorkspaceScriptRunOutcome) => void;
};

type Event =
  | { kind: 'start'; ws: Ws; script: Script; epoch: number }
  | { kind: 'settle'; ws: Ws; script: Script; outcome: string; epoch: number }
  | { kind: 'activated'; ws: Ws; epoch: number };

class Harness {
  readonly events: Event[] = [];
  readonly pending: Pending[] = [];
  readonly epoch: Record<Ws, number> = { w0: 0, w1: 0, w2: 0 };
  readonly manager: WorkspaceActivationManager;

  constructor(readonly configs: Record<Ws, WsConfig>) {
    this.manager = new WorkspaceActivationManager({
      publishActivation: () => undefined,
      setNotice: () => undefined,
      clearNotice: () => undefined,
      resetScriptSteps: () => undefined,
      recordScriptStep: () => undefined,
      recordActivated: async () => undefined,
      awaitArtifacts: async () => undefined,
      resolveLifecycleConfig: async (id): Promise<ActivationLifecycleConfig> => {
        const ws = id as Ws;
        const config = this.configs[ws];
        return {
          scripts: {
            prepare: config.prepare ? commandOf(ws, 'prepare') : undefined,
            setup: config.setup ? commandOf(ws, 'setup') : undefined,
            run: config.run ? commandOf(ws, 'run') : undefined,
            teardown: config.teardown ? commandOf(ws, 'teardown') : undefined,
          },
          shellSetup: '',
          env: {},
          autoRunSetup: config.autoRunSetup,
          autoRunRun: config.autoRunRun,
        };
      },
      runner: { run: (input) => this.run(input) },
    });
  }

  private wsOfCwd(cwd: string): Ws {
    const ws = WORKSPACES.find((candidate) => pathOf(candidate) === cwd);
    if (!ws) throw new Error(`script ran outside every workspace: ${cwd}`);
    return ws;
  }

  private run(input: WorkspaceScriptRunInput): Promise<WorkspaceScriptRunOutcome> {
    const ws = this.wsOfCwd(input.cwd);
    const script = input.id as Script;
    expect(input.command).toBe(commandOf(ws, script));
    const epoch = this.epoch[ws];
    this.events.push({ kind: 'start', ws, script, epoch });
    const record = (outcome: WorkspaceScriptRunOutcome) => {
      this.events.push({ kind: 'settle', ws, script, outcome: outcome.status, epoch });
      return outcome;
    };
    if (script === 'teardown') {
      return Promise.resolve(
        record(
          this.configs[ws].teardownFails
            ? { status: 'failed', message: teardownMessage(ws), outputTail: '' }
            : { status: 'succeeded', outputTail: '' }
        )
      );
    }
    return new Promise((resolve) => {
      const entry: Pending = {
        ws,
        script,
        resolve: (outcome) => {
          const index = this.pending.indexOf(entry);
          if (index < 0) return;
          this.pending.splice(index, 1);
          resolve(record(outcome));
        },
      };
      this.pending.push(entry);
      input.signal?.addEventListener('abort', () =>
        entry.resolve({ status: 'cancelled', message: 'aborted', outputTail: '' })
      );
    });
  }

  startsOf(ws: Ws, script: Script, epoch?: number) {
    return this.events.filter(
      (event) =>
        event.kind === 'start' &&
        event.ws === ws &&
        event.script === script &&
        (epoch === undefined || event.epoch === epoch)
    );
  }

  indexOf(predicate: (event: Event) => boolean): number {
    return this.events.findIndex(predicate);
  }
}

async function flush(): Promise<void> {
  await drainMicrotasks();
}

type Model = { active: Record<Ws, boolean> };

/** Progress: what must have happened by now in each active workspace's current activation. */
function checkProgress(model: Model, h: Harness): void {
  for (const ws of WORKSPACES) {
    expect(h.manager.isActive(ws), `${ws} active`).toBe(model.active[ws]);
    const epoch = h.epoch[ws];
    if (epoch === 0) continue;
    const config = h.configs[ws];
    const startCount = (script: Script) => h.startsOf(ws, script, epoch).length;
    const settled = (script: Script) =>
      h.events.find(
        (e) => e.kind === 'settle' && e.ws === ws && e.script === script && e.epoch === epoch
      );
    for (const script of ['prepare', 'setup', 'run'] as const) {
      expect(startCount(script), `${ws}#${epoch} ${script} started twice`).toBeLessThanOrEqual(1);
    }
    expect(
      h.events.filter((e) => e.kind === 'activated' && e.ws === ws && e.epoch === epoch).length
    ).toBeLessThanOrEqual(1);
    if (!model.active[ws]) continue;
    if (config.prepare) expect(startCount('prepare'), `${ws}#${epoch} prepare`).toBe(1);
    const activated = !config.prepare || settled('prepare') !== undefined;
    expect(
      h.indexOf((e) => e.kind === 'activated' && e.ws === ws && e.epoch === epoch) >= 0,
      `${ws}#${epoch} activated`
    ).toBe(activated);
    const setupAllowed = config.setup && config.autoRunSetup;
    if (activated && setupAllowed) expect(startCount('setup'), `${ws}#${epoch} setup`).toBe(1);
    const setupDone = setupAllowed
      ? (() => {
          const setup = settled('setup');
          return setup?.kind === 'settle' && setup.outcome === 'succeeded';
        })()
      : activated;
    if (setupDone && config.run && config.autoRunRun) {
      expect(startCount('run'), `${ws}#${epoch} run`).toBe(1);
    }
  }
}

function checkInvariants(h: Harness): void {
  for (const ws of WORKSPACES) {
    const config = h.configs[ws];
    // ba6bbe0d7d: run starts only when the workspace allows auto-run.
    if (!config.autoRunRun) expect(h.startsOf(ws, 'run')).toEqual([]);
    if (!config.autoRunSetup) expect(h.startsOf(ws, 'setup')).toEqual([]);
    for (let epoch = 1; epoch <= h.epoch[ws]; epoch += 1) {
      const startIndex = (script: Script) =>
        h.indexOf(
          (e) => e.kind === 'start' && e.ws === ws && e.script === script && e.epoch === epoch
        );
      const settle = (script: Script) =>
        h.events.find(
          (e) => e.kind === 'settle' && e.ws === ws && e.script === script && e.epoch === epoch
        );
      const settleIndex = (script: Script) =>
        h.indexOf(
          (e) => e.kind === 'settle' && e.ws === ws && e.script === script && e.epoch === epoch
        );
      const activatedIndex = h.indexOf(
        (e) => e.kind === 'activated' && e.ws === ws && e.epoch === epoch
      );
      // Activation resolves only after prepare settled.
      if (activatedIndex >= 0 && config.prepare) {
        const prepared = settleIndex('prepare');
        expect(prepared, `${ws}#${epoch} activated before prepare settled`).toBeGreaterThanOrEqual(
          0
        );
        expect(prepared).toBeLessThan(activatedIndex);
      }
      const setupStart = startIndex('setup');
      if (setupStart >= 0 && config.prepare) {
        const prepared = settleIndex('prepare');
        expect(prepared).toBeGreaterThanOrEqual(0);
        expect(prepared).toBeLessThan(setupStart);
      }
      const runStart = startIndex('run');
      // Run waits on prepare too, whether or not setup runs in between.
      if (runStart >= 0 && config.prepare) {
        const prepared = settleIndex('prepare');
        expect(
          prepared,
          `${ws}#${epoch} run started before prepare settled`
        ).toBeGreaterThanOrEqual(0);
        expect(prepared).toBeLessThan(runStart);
      }
      if (runStart >= 0 && config.setup && config.autoRunSetup) {
        const setup = settle('setup');
        expect(setup?.kind === 'settle' && setup.outcome).toBe('succeeded');
        expect(settleIndex('setup')).toBeLessThan(runStart);
      }
      const teardownStart = startIndex('teardown');
      if (teardownStart >= 0) {
        // Every script of this activation settled before teardown began.
        for (const script of ['prepare', 'setup', 'run'] as const) {
          if (startIndex(script) >= 0) expect(settleIndex(script)).toBeLessThan(teardownStart);
        }
      }
    }
  }
}

class Activate implements fc.AsyncCommand<Model, Harness> {
  constructor(readonly ws: Ws) {}
  check(model: Readonly<Model>): boolean {
    return !model.active[this.ws];
  }
  async run(model: Model, h: Harness): Promise<void> {
    h.epoch[this.ws] += 1;
    const epoch = h.epoch[this.ws];
    model.active[this.ws] = true;
    void h.manager.activate(this.ws, pathOf(this.ws)).then(() => {
      h.events.push({ kind: 'activated', ws: this.ws, epoch });
    });
    await flush();
    checkInvariants(h);
    checkProgress(model, h);
  }
  toString(): string {
    return `activate(${this.ws})`;
  }
}

class Settle implements fc.AsyncCommand<Model, Harness> {
  constructor(
    readonly ws: Ws,
    readonly status: 'succeeded' | 'failed'
  ) {}
  check(): boolean {
    return true;
  }
  async run(model: Model, h: Harness): Promise<void> {
    const entry = h.pending.find((pending) => pending.ws === this.ws);
    if (!entry) return;
    entry.resolve(
      this.status === 'succeeded'
        ? { status: 'succeeded', outputTail: '' }
        : { status: 'failed', message: `${entry.script} failed`, outputTail: '' }
    );
    await flush();
    checkInvariants(h);
    checkProgress(model, h);
  }
  toString(): string {
    return `settle(${this.ws}, ${this.status})`;
  }
}

class Deactivate implements fc.AsyncCommand<Model, Harness> {
  constructor(readonly ws: Ws) {}
  check(model: Readonly<Model>): boolean {
    return model.active[this.ws];
  }
  async run(model: Model, h: Harness): Promise<void> {
    model.active[this.ws] = false;
    const result = await h.manager.deactivate(this.ws);
    await flush();
    const config = h.configs[this.ws];
    expect(h.pending.filter((pending) => pending.ws === this.ws)).toEqual([]);
    expect(h.startsOf(this.ws, 'teardown', h.epoch[this.ws])).toHaveLength(config.teardown ? 1 : 0);
    expect(result.teardownFailure).toEqual(
      config.teardown && config.teardownFails ? { message: teardownMessage(this.ws) } : null
    );
    checkInvariants(h);
    checkProgress(model, h);
  }
  toString(): string {
    return `deactivate(${this.ws})`;
  }
}

const wsArb = fc.constantFrom(...WORKSPACES);
const commandsArb = fc.commands(
  [
    wsArb.map((ws) => new Activate(ws)),
    fc
      .tuple(wsArb, fc.constantFrom('succeeded' as const, 'failed' as const))
      .map(([ws, status]) => new Settle(ws, status)),
    fc
      .tuple(wsArb, fc.constant('succeeded' as const))
      .map(([ws, status]) => new Settle(ws, status)),
    wsArb.map((ws) => new Deactivate(ws)),
  ],
  { size: '+1' }
);

describe('WorkspaceActivationManager (property)', () => {
  it(
    'runs each workspace own scripts in order, gated by prepare and the auto-run toggles',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.record({ w0: wsConfigArb, w1: wsConfigArb, w2: wsConfigArb }),
          commandsArb,
          async (configs, commands) => {
            const h = new Harness(configs);
            try {
              await fc.asyncModelRun(
                () => ({ model: { active: { w0: false, w1: false, w2: false } }, real: h }),
                commands
              );
            } finally {
              for (const ws of WORKSPACES) {
                if (h.manager.isActive(ws)) await h.manager.deactivate(ws);
              }
            }
          }
        ),
        { interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8), markInterruptAsFailure: true }
      );
    },
    TIMEOUT_MS
  );
});

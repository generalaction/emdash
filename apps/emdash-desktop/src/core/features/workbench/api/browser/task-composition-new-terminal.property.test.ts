/**
 * Law: across any interleaving of new-terminal requests (command, hotkey), creations settling
 * with success or failure, and terminals being closed, the task creates exactly one terminal per
 * request that arrives while no creation is in flight, none for a request that overlaps one, the
 * in-flight guard is released after success and after failure, and closing terminals (including
 * the last) never creates one on its own.
 *
 * Guards:
 * - 06c8dc922a (#2045) overlapping new-terminal requests (panel hotkey plus task command) each
 *   created a terminal; the in-flight guard and its release in `finally`
 * - d5b80efde1 (#2019) closing the last terminal auto-created a replacement, racing user creation
 *   into duplicates
 * Not claimed from #2045: d567f837c7 (removed the panel's second hotkey handler, UI wiring this
 * property does not render) and 9d13a9bc37 (routed the drawer's auto-create reaction through the
 * guard; that reaction no longer exists).
 */
import fc from 'fast-check';
import { observable, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import type { TaskTerminalSelectionState } from '@core/features/tasks/contributions/mementos';
import type { TerminalManagerStore } from '@core/features/terminals/api/browser/task-terminal/terminal-manager';
import { TerminalTabViewStore } from '@core/features/terminals/api/browser/task-terminal/terminal-tab-view-store';
import { TaskComposition } from '@core/features/workbench/api/browser/task-composition';
import type { MementoHandle } from '@core/primitives/mementos/browser';

vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

type Pending = { id: string; settle: (ok: boolean) => void };

/** Terminal manager stand-in: creation registers the terminal at once and settles on demand. */
class FakeTerminals {
  readonly terminals = observable.map<string, { data: { name: string } }>();
  readonly isLoaded = true;
  createCalls = 0;
  readonly pending: Pending[] = [];

  createDefaultTerminal(_shell: unknown, id: string): Promise<{ id: string }> {
    this.createCalls += 1;
    runInAction(() => this.terminals.set(id, { data: { name: id } }));
    return new Promise((resolve, reject) => {
      const pending: Pending = {
        id,
        settle: (ok) => {
          this.pending.splice(this.pending.indexOf(pending), 1);
          if (ok) {
            resolve({ id });
          } else {
            runInAction(() => this.terminals.delete(id));
            reject(new Error('create failed'));
          }
        },
      };
      this.pending.push(pending);
    });
  }

  async deleteTerminal(id: string): Promise<void> {
    runInAction(() => this.terminals.delete(id));
  }
}

function selectionHandle(): MementoHandle<TaskTerminalSelectionState> {
  const box = observable.box<TaskTerminalSelectionState>({
    version: '1',
    tabOrder: [],
    activeTabId: undefined,
  });
  return {
    get value() {
      return box.get();
    },
    update(next: (current: TaskTerminalSelectionState) => TaskTerminalSelectionState) {
      runInAction(() => box.set(next(box.get())));
    },
  } as unknown as MementoHandle<TaskTerminalSelectionState>;
}

type World = {
  terminals: FakeTerminals;
  tabs: TerminalTabViewStore;
  composition: TaskComposition;
  requests: Promise<string | undefined>[];
};

type Model = { inFlight: boolean; creations: number; terminals: number };

function createWorld(): World {
  const terminals = new FakeTerminals();
  const handle = selectionHandle();
  const tabs = new TerminalTabViewStore(handle, () => terminals as unknown as TerminalManagerStore);
  const composition = Object.create(TaskComposition.prototype) as TaskComposition;
  Object.defineProperties(composition, {
    _isCreatingTerminal: { value: false, writable: true },
    _terminals: { value: terminals },
    _terminalSelectionHandle: { value: handle },
    terminalTabs: { value: tabs },
    chrome: { value: { commands: { openTerminalDrawer() {} } } },
  });
  return { terminals, tabs, composition, requests: [] };
}

function expectAgreement(model: Model, world: World): void {
  expect(world.terminals.createCalls).toBe(model.creations);
  expect(world.terminals.terminals.size).toBe(model.terminals);
  expect(world.terminals.pending.length).toBe(model.inFlight ? 1 : 0);
}

class RequestCommand implements fc.AsyncCommand<Model, World> {
  check(): boolean {
    return true;
  }
  async run(model: Model, world: World): Promise<void> {
    world.requests.push(world.composition.openNewTerminal());
    if (!model.inFlight) {
      model.inFlight = true;
      model.creations += 1;
      model.terminals += 1;
    }
    expectAgreement(model, world);
  }
  toString(): string {
    return 'newTerminal';
  }
}

class SettleCommand implements fc.AsyncCommand<Model, World> {
  constructor(readonly ok: boolean) {}
  check(model: Model): boolean {
    return model.inFlight;
  }
  async run(model: Model, world: World): Promise<void> {
    world.terminals.pending[0]?.settle(this.ok);
    await Promise.all(world.requests.splice(0));
    model.inFlight = false;
    if (!this.ok) model.terminals -= 1;
    expectAgreement(model, world);
  }
  toString(): string {
    return this.ok ? 'creationSucceeds' : 'creationFails';
  }
}

class CloseTerminalCommand implements fc.AsyncCommand<Model, World> {
  constructor(readonly index: number) {}
  check(model: Model): boolean {
    return !model.inFlight && model.terminals > 0;
  }
  async run(model: Model, world: World): Promise<void> {
    const ids = [...world.terminals.terminals.keys()];
    world.tabs.removeTab(ids[this.index % ids.length]);
    await Promise.resolve();
    model.terminals -= 1;
    expectAgreement(model, world);
  }
  toString(): string {
    return `closeTerminal(${this.index})`;
  }
}

describe('TaskComposition.openNewTerminal (property)', () => {
  it('creates one terminal per non-overlapping request and none on its own', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.commands(
          [
            fc.constant(new RequestCommand()),
            fc.boolean().map((ok) => new SettleCommand(ok)),
            fc.nat().map((i) => new CloseTerminalCommand(i)),
          ],
          { maxCommands: 20 }
        ),
        async (commands) => {
          const world = createWorld();
          try {
            await fc.asyncModelRun(
              () => ({ model: { inFlight: false, creations: 0, terminals: 0 }, real: world }),
              commands
            );
          } finally {
            for (const pending of [...world.terminals.pending]) pending.settle(false);
            await Promise.all(world.requests);
            world.tabs.dispose();
          }
        }
      )
    );
  });
});

/**
 * Property: the quit coordinator asks before quitting exactly when a ready renderer can
 * answer, and quits at most once.
 *
 * Model-based (`fc.commands`) over the real `createShutdownCoordinator` with a fake main
 * window that emits the events Chromium emits: a sub-frame (iframe / <webview>) load or
 * an in-page navigation emits `did-start-loading` and never `did-navigate`; a main-frame
 * load emits `did-start-loading` then `did-navigate` (or `did-fail-load` with
 * isMainFrame=true when it fails).
 *
 * Law, for every command sequence:
 *  - a quit request in `idle` (no update install pending) emits `quit-confirmation-requested`
 *    if and only if the model's renderer is ready: it called `shutdownReady` and no main-frame
 *    navigation, failed main-frame load, crash or window close happened since;
 *  - otherwise it shuts down; `exit` is called at most once and nothing is emitted after it;
 *  - a cancelled prompt returns to `idle`, a confirmed one shuts down.
 * The session summary is answered before the next command: this property does not cover
 * the renderer becoming unavailable while the summary is being read.
 *
 * Guards:
 *  - 9f3b1156b7 (#3586) quit skipped the save/quit prompts after an HTML preview or a
 *    browser tab had loaded (sub-frame `did-start-loading` dropped renderer readiness).
 */
import type { BrowserWindow } from 'electron';
import fc from 'fast-check';
import { describe, it, vi } from 'vitest';
import type { DesktopHostEvent } from '@core/primitives/desktop-host/api/host-contract';
import { createShutdownCoordinator, type ShutdownCoordinator } from './coordinator';

// A macrotask runs only once the microtask queue is empty, so waiting for one drains every
// pending microtask, however long the chain (captured before any fake timers are installed).
const realSetImmediate = globalThis.setImmediate;
const drainMicrotasks = () => new Promise<void>((resolve) => realSetImmediate(() => resolve()));

vi.mock('@main/lib/logger', () => ({
  log: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

type Model = {
  ready: boolean;
  closed: boolean;
  phase: 'idle' | 'confirming' | 'shutting-down';
  exits: number;
};

type Real = {
  coordinator: ShutdownCoordinator;
  events: Array<DesktopHostEvent['type'] | 'exit'>;
  requestIds: string[];
  emitContents(event: string, ...args: unknown[]): void;
  close(): void;
};

const summary = {
  acpSessions: 0,
  localTuiSessions: 0,
  remoteSessions: 0,
  terminals: 0,
  incomplete: false,
};

function setup(): Real {
  const contentsHandlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const windowHandlers = new Map<string, Array<() => void>>();
  let destroyed = false;
  const window = {
    isDestroyed: () => destroyed,
    isMinimized: () => false,
    restore: () => {},
    show: () => {},
    focus: () => {},
    on: (event: string, handler: () => void) => {
      windowHandlers.set(event, [...(windowHandlers.get(event) ?? []), handler]);
    },
    webContents: {
      id: 3,
      isDestroyed: () => destroyed,
      on: (event: string, handler: (...args: unknown[]) => void) => {
        contentsHandlers.set(event, [...(contentsHandlers.get(event) ?? []), handler]);
      },
    },
  } as unknown as BrowserWindow;
  const events: Real['events'] = [];
  const requestIds: string[] = [];
  const coordinator = createShutdownCoordinator({
    emit: (event) => {
      events.push(event.type);
      if (event.type === 'quit-confirmation-requested') requestIds.push(event.requestId);
    },
    getActiveSessionSummary: async () => summary,
    isInstallRequested: () => false,
    runCleanup: async () => {},
    exit: () => events.push('exit'),
  });
  coordinator.watchWindow(window);
  return {
    coordinator,
    events,
    requestIds,
    emitContents: (event, ...args) => contentsHandlers.get(event)?.forEach((h) => h(...args)),
    close: () => {
      destroyed = true;
      windowHandlers.get('closed')?.forEach((h) => h());
    },
  };
}

async function settle(): Promise<void> {
  await drainMicrotasks();
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

class Ready implements fc.AsyncCommand<Model, Real> {
  check = (m: Readonly<Model>) => !m.closed;
  async run(m: Model, r: Real) {
    r.coordinator.markShutdownReady();
    m.ready = true;
  }
  toString = () => 'shutdownReady';
}

class SubFrameLoad implements fc.AsyncCommand<Model, Real> {
  constructor(readonly kind: 'iframe' | 'webview' | 'in-page') {}
  check = () => true;
  async run(_m: Model, r: Real) {
    r.emitContents('did-start-loading');
    if (this.kind === 'in-page') r.emitContents('did-navigate-in-page');
    else r.emitContents('did-frame-navigate');
    r.emitContents('did-stop-loading');
  }
  toString = () => `subFrameLoad(${this.kind})`;
}

class SubFrameFail implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(_m: Model, r: Real) {
    r.emitContents('did-start-loading');
    r.emitContents('did-fail-load', {}, -105, 'NAME_NOT_RESOLVED', 'https://x.invalid', false);
  }
  toString = () => 'subFrameFail';
}

class MainFrameLoad implements fc.AsyncCommand<Model, Real> {
  constructor(readonly fails: boolean) {}
  check = (m: Readonly<Model>) => !m.closed;
  async run(m: Model, r: Real) {
    r.emitContents('did-start-loading');
    if (this.fails) {
      r.emitContents('did-fail-load', {}, -6, 'FILE_NOT_FOUND', 'app://index.html', true);
    } else {
      r.emitContents('did-navigate');
    }
    m.ready = false;
    await settle();
    if (m.phase === 'confirming') m.phase = 'idle';
  }
  toString = () => (this.fails ? 'mainFrameLoadFailed' : 'mainFrameNavigate');
}

class Crash implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(m: Model, r: Real) {
    r.emitContents('render-process-gone');
    m.ready = false;
    await settle();
    if (m.phase === 'confirming') m.phase = 'idle';
  }
  toString = () => 'renderProcessGone';
}

class Close implements fc.AsyncCommand<Model, Real> {
  check = (m: Readonly<Model>) => !m.closed;
  async run(m: Model, r: Real) {
    r.close();
    m.ready = false;
    m.closed = true;
    await settle();
    if (m.phase === 'confirming') m.phase = 'idle';
  }
  toString = () => 'closeWindow';
}

class Quit implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(m: Model, r: Real) {
    const before = r.events.length;
    void r.coordinator.handleQuitRequested();
    await settle();
    const emitted = r.events.slice(before);
    if (m.phase !== 'idle') {
      check(emitted.length === 0, `quit while ${m.phase} emitted ${emitted}`);
      return;
    }
    if (m.ready) {
      check(
        emitted.join() === 'quit-confirmation-requested',
        `ready renderer: expected a prompt, got [${emitted}]`
      );
      m.phase = 'confirming';
    } else {
      check(emitted.at(-1) === 'exit', `renderer not ready: expected exit, got [${emitted}]`);
      m.phase = 'shutting-down';
      m.exits += 1;
    }
  }
  toString = () => 'quit';
}

class Answer implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly confirmed: boolean,
    readonly flush: 'ack' | 'deadline'
  ) {}
  check = (m: Readonly<Model>) => m.phase === 'confirming';
  async run(m: Model, r: Real) {
    const before = r.events.length;
    r.coordinator.resolveQuitConfirmation(r.requestIds.at(-1)!, this.confirmed);
    await settle();
    if (this.confirmed && m.ready) {
      // A ready renderer is asked to flush; it acks or the 2 s flush deadline passes.
      check(r.events.at(-1) === 'shutdown-started', 'ready renderer was not asked to flush');
      if (this.flush === 'ack') r.coordinator.ackShutdownFlush();
      else await vi.advanceTimersByTimeAsync(2_000);
      await settle();
    }
    const emitted = r.events.slice(before);
    if (this.confirmed) {
      check(emitted.at(-1) === 'exit', `confirmed quit did not exit: [${emitted}]`);
      m.phase = 'shutting-down';
      m.exits += 1;
    } else {
      check(r.coordinator.state === 'idle', `cancelled quit left state ${r.coordinator.state}`);
      m.phase = 'idle';
    }
  }
  toString = () => `answer(${this.confirmed}, ${this.flush})`;
}

// Duplicates weight the common path (ready → sub-frame activity → quit) over the
// invalidating events, which otherwise make most sequences trivially "not ready".
const ready = fc.constant(new Ready());
const subFrame = fc.oneof(
  fc.constantFrom('iframe', 'webview', 'in-page').map((k) => new SubFrameLoad(k)),
  fc.constant(new SubFrameFail())
);
const quit = fc.constant(new Quit());
const commands = [
  ready,
  ready,
  subFrame,
  subFrame,
  subFrame,
  quit,
  quit,
  fc
    .tuple(fc.boolean(), fc.constantFrom<'ack' | 'deadline'>('ack', 'deadline'))
    .map(([confirmed, flush]) => new Answer(confirmed, flush)),
  fc.boolean().map((fails) => new MainFrameLoad(fails)),
  fc.constant(new Crash()),
  fc.constant(new Close()),
];

describe('ShutdownCoordinator (property)', () => {
  it('prompts exactly when a ready renderer can answer, and exits at most once', async () => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 15 }), async (cmds) => {
        // Fake timers live only inside one run, so a failing run cannot leave them installed
        // while fast-check reports it, and no timer leaks into the next run or shrink step.
        vi.useFakeTimers();
        try {
          const real = setup();
          const model: Model = { ready: false, closed: false, phase: 'idle', exits: 0 };
          await fc.asyncModelRun(() => ({ model, real }), cmds);
          check(real.events.filter((e) => e === 'exit').length <= 1, 'exit called twice');
          const exitAt = real.events.indexOf('exit');
          check(exitAt === -1 || exitAt === real.events.length - 1, 'event emitted after exit');
        } finally {
          vi.clearAllTimers();
          vi.useRealTimers();
        }
      })
    );
  });
});

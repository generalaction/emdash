// Law: for every runtime history and every coalescing of its snapshots and interleaving of page
// responses, no turn, item or prompt is ever duplicated, reordered or dropped from view, and once
// the latest snapshot and a full page are delivered the view equals the runtime.
// Guards: 8c84106375 (#3204) preserve transcript continuity across turn handoffs; only the
//   outgoing-turn retention in `activeTurn.set`, not its page-coverage or generation hunks
// Guards: ee9567035d (#3204) retain pending prompts across live turns; only the rule that a
//   pending prompt clears when a turn containing it appears, not "on any live turn"
//
// Not covered: orders in which a history page and a live snapshot cross, that is a page that
// commits the turn still shown as live arriving before the snapshot that ends it, or a snapshot
// older than a page already applied arriving after it. The model does not generate those orders.
//
// Model-based test of the client transcript fed by a simulated ACP runtime. The runtime
// publishes atomic TranscriptSnapshots (any subsequence of which may reach the client:
// coalescing is arbitrary chunking) and answers history page requests whose responses
// arrive later, in any order. The client is the production `createChatState` +
// `connectSession` pair.
import type { HistoryPage, TranscriptSnapshot } from '@emdash/core/runtimes/acp/api/client';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { ChatContext } from '../chat-context';
import type { TranscriptItem, TranscriptTurn } from '../model';
import { connectSession, createChatState, type ChatState } from './chat-state';

// createParseCaches pulls in a DOM-only markdown parser; the transcript laws never parse.
vi.mock('../core/caches', () => ({ createParseCaches: () => ({ clearAll() {} }) }));

const GENERATION = 'g';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type Model = {
  // Runtime (authoritative) state.
  revision: number;
  history: TranscriptTurn[];
  active: TranscriptTurn | null;
  nextSeq: number;
  queuedPrompt: string | null;
  // Undelivered snapshots, oldest first, and in-flight page responses.
  published: TranscriptSnapshot[];
  inflight: HistoryPage[];
  // Client-side bookkeeping.
  pendingPrompt: string | null;
  sentPrompts: string[];
  seenTurns: Set<string>;
  seenItems: Set<string>;
  promptCounter: number;
  // Seq of the live turn in the last snapshot delivered to the client.
  shownActiveSeq: number | null;
  // Highest history revision among pages the client has applied.
  appliedRevision: number;
};

type Real = {
  chat: ChatState;
  deliver(snapshot: TranscriptSnapshot): void;
};

function lastCommittedSeq(m: Model): number | null {
  return m.history.at(-1)?.seq ?? null;
}

function publish(m: Model): void {
  m.published.push({
    generation: GENERATION,
    historyRevision: m.revision,
    lastCommittedTurnSeq: lastCommittedSeq(m),
    activeTurn: m.active ? clone(m.active) : null,
  });
}

function commitActive(m: Model, outcome: 'done' | 'cancelled'): void {
  if (!m.active) return;
  m.history.push({ ...m.active, outcome: { kind: outcome } });
  m.active = null;
  m.revision += 1;
}

function visibleTurns(real: Real): TranscriptTurn[] {
  const { displayTurns, activeTurnSnapshot } = real.chat.transcript.state;
  const turns = [...displayTurns, ...(activeTurnSnapshot ? [activeTurnSnapshot] : [])];
  return clone(turns);
}

function promptOccurrences(real: Real, promptId: string, turns: TranscriptTurn[]): number {
  const pending = real.chat.session.state.pendingPrompt?.id === promptId ? 1 : 0;
  let inTranscript = 0;
  for (const turn of turns) {
    for (const item of turn.items) {
      if (item.kind === 'message' && item.promptId === promptId) inTranscript += 1;
    }
  }
  return pending + inTranscript;
}

/** Laws that must hold after every step, whatever was delivered so far. */
function checkInvariants(m: Model, real: Real): void {
  const turns = visibleTurns(real);
  const turnIds = turns.map((turn) => turn.id);
  const itemIds = turns.flatMap((turn) => turn.items.map((item) => item.id));
  // Never duplicated.
  expect(new Set(turnIds).size, `duplicate turns ${turnIds.join(',')}`).toBe(turnIds.length);
  expect(new Set(itemIds).size, `duplicate items ${itemIds.join(',')}`).toBe(itemIds.length);
  // Never reordered: turns by seq, and each turn's items in the runtime's order. The runtime only
  // appends items, so a turn shown from any earlier snapshot or page is a prefix of it.
  const seqs = turns.map((turn) => turn.seq);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  for (const turn of turns) {
    const runtime = [...m.history, ...(m.active ? [m.active] : [])].find((t) => t.id === turn.id);
    const runtimeIds = runtime?.items.map((item) => item.id) ?? [];
    const shownIds = turn.items.map((item) => item.id);
    expect(shownIds, `items of ${turn.id}`).toEqual(runtimeIds.slice(0, shownIds.length));
  }
  // Continuity: nothing once shown disappears (the runtime never deletes turns or items).
  const visibleTurnIds = new Set(turnIds);
  const visibleItemIds = new Set(itemIds);
  for (const id of m.seenTurns) expect(visibleTurnIds, `turn ${id} vanished`).toContain(id);
  for (const id of m.seenItems) expect(visibleItemIds, `item ${id} vanished`).toContain(id);
  for (const id of turnIds) m.seenTurns.add(id);
  for (const id of itemIds) m.seenItems.add(id);
  // Every sent prompt is shown exactly once: as the pending prompt or in the transcript.
  for (const promptId of m.sentPrompts) {
    expect(promptOccurrences(real, promptId, turns), `prompt ${promptId} shown`).toBe(1);
  }
  // The pending prompt is acknowledged once a turn containing it is shown, and not before.
  const pending = m.pendingPrompt;
  const shown = turns.some((turn) =>
    turn.items.some((item) => item.kind === 'message' && item.promptId === pending)
  );
  if (pending !== null && shown) m.pendingPrompt = null;
  expect(real.chat.session.state.pendingPrompt?.id ?? null, 'pending prompt').toBe(m.pendingPrompt);
}

// ── Runtime commands ──────────────────────────────────────────────────────────

class SendPrompt implements fc.Command<Model, Real> {
  check(m: Readonly<Model>): boolean {
    return m.pendingPrompt === null && m.queuedPrompt === null;
  }
  run(m: Model, real: Real): void {
    const id = `p${m.promptCounter++}`;
    m.pendingPrompt = id;
    m.queuedPrompt = id;
    m.sentPrompts.push(id);
    real.chat.session.setPendingPrompt({ id, text: `prompt ${id}` });
    checkInvariants(m, real);
  }
  toString(): string {
    return 'SendPrompt';
  }
}

/** Opens a turn; an open turn is committed first, in the same atomic snapshot (handoff). */
class StartTurn implements fc.Command<Model, Real> {
  constructor(readonly fromPrompt: boolean) {}
  check(m: Readonly<Model>): boolean {
    return !this.fromPrompt || m.queuedPrompt !== null;
  }
  run(m: Model, real: Real): void {
    commitActive(m, 'done');
    const seq = m.nextSeq++;
    const id = `t${seq}`;
    const items: TranscriptItem[] = [];
    if (this.fromPrompt && m.queuedPrompt) {
      items.push({
        kind: 'message',
        id: `${id}:user`,
        seq: 0,
        role: 'user',
        promptId: m.queuedPrompt,
        text: `prompt ${m.queuedPrompt}`,
      });
      m.queuedPrompt = null;
    } else {
      items.push({ kind: 'notification', id: `${id}:notice`, seq: 0, title: 'Monitor', text: id });
    }
    m.active = { id, seq, initiator: this.fromPrompt ? 'user' : 'agent', items };
    publish(m);
    checkInvariants(m, real);
  }
  toString(): string {
    return `StartTurn(${this.fromPrompt ? 'prompt' : 'agent'})`;
  }
}

class Stream implements fc.Command<Model, Real> {
  constructor(
    readonly newItem: boolean,
    readonly text: string
  ) {}
  check(m: Readonly<Model>): boolean {
    return m.active !== null;
  }
  run(m: Model, real: Real): void {
    const active = m.active!;
    const last = active.items.at(-1);
    if (!this.newItem && last?.kind === 'message' && last.role === 'assistant') {
      active.items[active.items.length - 1] = { ...last, text: last.text + this.text };
    } else {
      const seq = active.items.length;
      active.items.push({
        kind: 'message',
        id: `${active.id}:a${seq}`,
        seq,
        role: 'assistant',
        text: this.text,
      });
    }
    publish(m);
    checkInvariants(m, real);
  }
  toString(): string {
    return `Stream(${this.newItem ? 'new' : 'append'}, ${JSON.stringify(this.text)})`;
  }
}

class EndTurn implements fc.Command<Model, Real> {
  constructor(readonly outcome: 'done' | 'cancelled') {}
  check(m: Readonly<Model>): boolean {
    return m.active !== null;
  }
  run(m: Model, real: Real): void {
    commitActive(m, this.outcome);
    publish(m);
    checkInvariants(m, real);
  }
  toString(): string {
    return `EndTurn(${this.outcome})`;
  }
}

/** The runtime rewrites a committed turn's content (history revision bump). */
class AmendHistory implements fc.Command<Model, Real> {
  constructor(readonly index: number) {}
  check(m: Readonly<Model>): boolean {
    return m.history.length > 0;
  }
  run(m: Model, real: Real): void {
    const index = this.index % m.history.length;
    const target = m.history[index];
    m.history[index] = {
      ...target,
      items: target.items.map((item) =>
        item.kind === 'message' && item.role === 'assistant'
          ? { ...item, text: `${item.text}*` }
          : item
      ),
    };
    m.revision += 1;
    publish(m);
    checkInvariants(m, real);
  }
  toString(): string {
    return `AmendHistory(${this.index})`;
  }
}

// ── Delivery commands ─────────────────────────────────────────────────────────

/**
 * Delivers one published snapshot, coalescing (dropping) every older one. A negative pick
 * delivers the latest (no coalescing lag).
 */
class DeliverSnapshot implements fc.Command<Model, Real> {
  constructor(readonly pick: number) {}
  check(m: Readonly<Model>): boolean {
    return m.published.length > 0;
  }
  run(m: Model, real: Real): void {
    const index = this.pick < 0 ? m.published.length - 1 : this.pick % m.published.length;
    const snapshot = m.published[index];
    // The second excluded race (see the header): a snapshot older than a page already applied.
    m.published = m.published.slice(index + 1);
    // Discarded like a coalesced snapshot, so it does not hold back the snapshots behind it.
    if (snapshot.historyRevision < m.appliedRevision) return;
    m.shownActiveSeq = snapshot.activeTurn?.seq ?? null;
    real.deliver(snapshot);
    checkInvariants(m, real);
  }
  toString(): string {
    return `DeliverSnapshot(${this.pick})`;
  }
}

type Range = 'all' | 'tail' | 'head';

/** Captures a history page at the runtime's current state; it is delivered later. */
class RequestPage implements fc.Command<Model, Real> {
  constructor(
    readonly range: Range,
    readonly at: number
  ) {}
  check(): boolean {
    return true;
  }
  run(m: Model, real: Real): void {
    const pivot = m.history.length > 0 ? m.history[this.at % m.history.length].seq : null;
    const fromSeq = this.range === 'tail' ? pivot : null;
    const beforeSeq = this.range === 'head' ? pivot : null;
    const turns = m.history.filter(
      (turn) =>
        (fromSeq === null || turn.seq >= fromSeq) && (beforeSeq === null || turn.seq < beforeSeq)
    );
    m.inflight.push({
      kind: 'available',
      turns: clone(turns),
      nextCursor: fromSeq,
      position: {
        generation: GENERATION,
        historyRevision: m.revision,
        lastCommittedTurnSeq: lastCommittedSeq(m),
      },
      coverage: { fromSeq, beforeSeq },
    });
    checkInvariants(m, real);
  }
  toString(): string {
    return `RequestPage(${this.range}, ${this.at})`;
  }
}

class DeliverPage implements fc.Command<Model, Real> {
  constructor(readonly pick: number) {}
  check(m: Readonly<Model>): boolean {
    return m.inflight.length > 0;
  }
  run(m: Model, real: Real): void {
    const index = this.pick % m.inflight.length;
    // The excluded race (see the header): this page commits the turn still shown as live.
    const candidate = m.inflight[index];
    const committedUpTo =
      candidate.kind === 'available' ? candidate.position.lastCommittedTurnSeq : null;
    if (m.shownActiveSeq !== null && committedUpTo !== null && committedUpTo >= m.shownActiveSeq)
      return;
    const [page] = m.inflight.splice(index, 1);
    if (page.kind === 'available') {
      m.appliedRevision = Math.max(m.appliedRevision, page.position.historyRevision);
    }
    real.chat.transcript.applyPage(page);
    checkInvariants(m, real);
  }
  toString(): string {
    return `DeliverPage(${this.pick})`;
  }
}

const requestPage = fc
  .tuple(fc.constantFrom<Range>('all', 'tail', 'head'), fc.nat(7))
  .map(([range, at]) => new RequestPage(range, at));
const deliverSnapshot = fc
  .oneof(fc.constant(-1), fc.nat(7))
  .map((pick) => new DeliverSnapshot(pick));
const deliverPage = fc.nat(7).map((pick) => new DeliverPage(pick));

// Delivery commands are listed twice to weight them: the interesting cases are the
// interleavings, not long runtime histories. Turn starts (handoffs) are weighted too: a turn the
// client shows live and then sees committed or replaced is the handoff 8c84106375 is about.
// Prompts and the turns that answer them are weighted so that a later prompt, sent once the
// first is acknowledged, follows in a good share of the scenarios.
const endTurn = fc
  .constantFrom<'done' | 'cancelled'>('done', 'cancelled')
  .map((outcome) => new EndTurn(outcome));
const startTurn = fc.boolean().map((fromPrompt) => new StartTurn(fromPrompt));
const commands = [
  fc.constant(new SendPrompt()),
  fc.constant(new SendPrompt()),
  startTurn,
  startTurn,
  fc.constant(new StartTurn(true)),
  fc
    .tuple(fc.boolean(), fc.constantFrom('a', 'b', ' c'))
    .map(([newItem, text]) => new Stream(newItem, text)),
  endTurn,
  endTurn,
  fc.nat(7).map((index) => new AmendHistory(index)),
  deliverSnapshot,
  deliverSnapshot,
  requestPage,
  requestPage,
  deliverPage,
  deliverPage,
];

function setup(): { model: Model; real: Real; dispose: () => void } {
  const chat = createChatState({} as ChatContext);
  let current: { pendingPermissions: []; transcript: TranscriptSnapshot } | null = null;
  const listeners = new Set<() => void>();
  const idle = { getSnapshot: () => null, subscribe: () => () => {} };
  const disconnect = connectSession(chat, {
    plan: idle,
    sessionState: {
      getSnapshot: () => current,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  const real: Real = {
    chat,
    deliver(snapshot) {
      current = { pendingPermissions: [], transcript: clone(snapshot) };
      for (const listener of listeners) listener();
    },
  };
  const model: Model = {
    revision: 0,
    history: [],
    active: null,
    nextSeq: 0,
    queuedPrompt: null,
    published: [],
    inflight: [],
    pendingPrompt: null,
    sentPrompts: [],
    seenTurns: new Set(),
    shownActiveSeq: null,
    appliedRevision: 0,
    seenItems: new Set(),
    promptCounter: 0,
  };
  publish(model);
  return {
    model,
    real,
    dispose() {
      disconnect();
      chat.dispose();
    },
  };
}

// Full-length command lists: short ones rarely show a turn live and then hand it off, or get to
// a second prompt.
const commandsArb = fc.commands(commands, { maxCommands: 50, size: 'max' });
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

function runScenario(cmds: Iterable<fc.Command<Model, Real>>): void {
  const { model, real, dispose } = setup();
  try {
    fc.modelRun(() => ({ model, real }), cmds);
    // Quiesce: the latest snapshot plus an authoritative full page.
    publish(model);
    new DeliverSnapshot(-1).run(model, real);
    new RequestPage('all', 0).run(model, real);
    new DeliverPage(model.inflight.length - 1).run(model, real);

    const { displayTurns, activeTurnSnapshot } = real.chat.transcript.state;
    expect(clone(displayTurns)).toEqual(model.history);
    expect(clone(activeTurnSnapshot)).toEqual(model.active);
    expect(real.chat.transcript.needsHistory).toBe(false);
  } finally {
    dispose();
  }
}

describe('chat transcript synchronization (model-based)', () => {
  it(
    'for every runtime history and every coalescing of its snapshots and interleaving of page ' +
      'responses, no turn, item or prompt is ever duplicated, reordered or dropped from view, ' +
      'and once the latest snapshot and a full page are delivered the view equals the runtime',
    () => {
      fc.assert(fc.property(commandsArb, runScenario), {
        interruptAfterTimeLimit: Math.floor(timeout * 0.8),
        markInterruptAsFailure: true,
      });
    },
    timeout
  );
});

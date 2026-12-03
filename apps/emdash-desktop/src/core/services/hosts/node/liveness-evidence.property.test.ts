import type { Clock } from '@emdash/shared/scheduling';
import type { WireMessage, WireTransport } from '@emdash/wire/rpc';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ChannelLivenessEvidence, observeChannel, type LivenessBudgets } from './liveness-evidence';

/*
 * Model-based law of Host channel liveness evidence (ADR 0008), observed through
 * observeChannel on a fake physical transport.
 *
 * For every sequence of: requests posted (call, snapshot, attach), cancels posted, results
 * received (for an outstanding request, or for an id that is not outstanding), pushed updates,
 * partial-frame byte activity, uncertainty marks and clock advances, the verdict equals the
 * specification:
 * - outstanding = posted requests - results for them - cancelled ones; `idle` iff none;
 * - the unanswered streak starts when outstanding becomes non-empty and restarts at every
 *   answer that leaves requests outstanding; a result for an id that is not outstanding
 *   answers nothing;
 * - silence counts from the latest byte heard since the last uncertainty mark, never from
 *   before the streak or the mark;
 * - `silent` when silence reaches its budget, else `unanswered` when the streak reaches its
 *   budget, else `pending`.
 *
 * Guards:
 * - e29368bf9d (#3444) a late result for a request that had already timed out or been
 *   cancelled reset the unanswered streak, so a half-open link flushing old results looked
 *   alive.
 */

const BUDGETS: LivenessBudgets = { silenceBudgetMs: 30_000, unansweredBudgetMs: 60_000 };

type Model = {
  now: number;
  outstanding: Set<string>;
  streakStartedAt: number | undefined;
  lastInboundAt: number;
  floor: number;
  heardSinceFloor: boolean;
  nextId: number;
};

type Real = {
  clock: { time: number };
  deliver(message: WireMessage): void;
  activity(): void;
  post(message: WireMessage): void;
  evidence: ChannelLivenessEvidence;
};

function expectedVerdict(model: Model) {
  if (model.streakStartedAt === undefined) return { kind: 'idle' };
  const unansweredForMs = Math.max(0, model.now - model.streakStartedAt);
  const lastHeard = model.heardSinceFloor ? model.lastInboundAt : -Infinity;
  const silentForMs = Math.max(
    0,
    model.now - Math.max(lastHeard, model.streakStartedAt, model.floor)
  );
  if (silentForMs >= BUDGETS.silenceBudgetMs)
    return { kind: 'silent', silentForMs, unansweredForMs };
  if (unansweredForMs >= BUDGETS.unansweredBudgetMs) {
    return { kind: 'unanswered', silentForMs, unansweredForMs };
  }
  return { kind: 'pending', silentForMs, unansweredForMs };
}

function check(model: Model, real: Real): void {
  expect(real.evidence.assess(BUDGETS)).toEqual(expectedVerdict(model));
}

function heard(model: Model): void {
  model.lastInboundAt = model.now;
  model.heardSinceFloor = true;
}

class PostRequest implements fc.Command<Model, Real> {
  constructor(readonly kind: 'call' | 'snapshot' | 'attach') {}
  check = () => true;
  run(model: Model, real: Real): void {
    const id = `r${model.nextId++}`;
    const message =
      this.kind === 'call'
        ? ({ kind: 'call', id, path: 'host.health', input: null } as WireMessage)
        : ({ kind: this.kind, id, topic: 't' } as unknown as WireMessage);
    real.post(message);
    if (model.outstanding.size === 0) model.streakStartedAt = model.now;
    model.outstanding.add(id);
    check(model, real);
  }
  toString = () => `post ${this.kind}`;
}

class Cancel implements fc.Command<Model, Real> {
  constructor(readonly pick: number) {}
  check = (model: Readonly<Model>) => model.outstanding.size > 0;
  run(model: Model, real: Real): void {
    const id = [...model.outstanding][this.pick % model.outstanding.size];
    if (id === undefined) throw new Error('unreachable');
    real.post({ kind: 'cancel', id } as WireMessage);
    model.outstanding.delete(id);
    if (model.outstanding.size === 0) model.streakStartedAt = undefined;
    check(model, real);
  }
  toString = () => `cancel #${this.pick}`;
}

class Answer implements fc.Command<Model, Real> {
  constructor(readonly pick: number) {}
  check = (model: Readonly<Model>) => model.outstanding.size > 0;
  run(model: Model, real: Real): void {
    const id = [...model.outstanding][this.pick % model.outstanding.size];
    if (id === undefined) throw new Error('unreachable');
    real.deliver({ kind: 'result', id, ok: true, value: null } as WireMessage);
    heard(model);
    model.outstanding.delete(id);
    model.streakStartedAt = model.outstanding.size === 0 ? undefined : model.now;
    check(model, real);
  }
  toString = () => `answer #${this.pick}`;
}

/** A result for an id that is not outstanding: withdrawn earlier, or never sent here. */
class StaleResult implements fc.Command<Model, Real> {
  constructor(readonly id: string) {}
  check = (model: Readonly<Model>) => !model.outstanding.has(this.id);
  run(model: Model, real: Real): void {
    real.deliver({ kind: 'result', id: this.id, ok: true, value: null } as WireMessage);
    heard(model);
    check(model, real);
  }
  toString = () => `stale result ${this.id}`;
}

class Push implements fc.Command<Model, Real> {
  check = () => true;
  run(model: Model, real: Real): void {
    real.deliver({ kind: 'update', topic: 't', value: null } as unknown as WireMessage);
    heard(model);
    check(model, real);
  }
  toString = () => 'push update';
}

class Bytes implements fc.Command<Model, Real> {
  check = () => true;
  run(model: Model, real: Real): void {
    real.activity();
    heard(model);
    check(model, real);
  }
  toString = () => 'bytes';
}

class MarkUncertain implements fc.Command<Model, Real> {
  check = () => true;
  run(model: Model, real: Real): void {
    real.evidence.markUncertain();
    model.floor = model.now;
    model.heardSinceFloor = false;
    check(model, real);
  }
  toString = () => 'mark uncertain';
}

class Advance implements fc.Command<Model, Real> {
  constructor(readonly ms: number) {}
  check = () => true;
  run(model: Model, real: Real): void {
    model.now += this.ms;
    real.clock.time = model.now;
    check(model, real);
  }
  toString = () => `advance ${this.ms}`;
}

const commands = [
  fc.constantFrom('call', 'snapshot', 'attach').map((kind) => new PostRequest(kind)),
  fc.nat(7).map((pick) => new Cancel(pick)),
  fc.nat(7).map((pick) => new Answer(pick)),
  fc
    .oneof(fc.constantFrom('r0', 'r1', 'r2', 'r3'), fc.constant('never-sent'))
    .map((id) => new StaleResult(id)),
  fc.constant(new Push()),
  fc.constant(new Bytes()),
  fc.constant(new MarkUncertain()),
  fc
    .oneof(fc.integer({ min: 1, max: 5_000 }), fc.constantFrom(29_999, 30_000, 59_999, 60_000))
    .map((ms) => new Advance(ms)),
];

function setup(): { model: Model; real: Real } {
  const clock = { time: 1_000 };
  const fakeClock: Clock = {
    now: () => clock.time,
    schedule: () => {
      throw new Error('the evidence does not schedule');
    },
    sleep: () => Promise.reject(new Error('the evidence does not sleep')),
  };
  const messageListeners = new Set<(message: WireMessage) => void>();
  const activityListeners = new Set<() => void>();
  const physical: WireTransport = {
    post: () => {},
    onMessage(cb) {
      messageListeners.add(cb);
      return () => messageListeners.delete(cb);
    },
    onDisconnect: () => () => {},
    onActivity(cb) {
      activityListeners.add(cb);
      return () => activityListeners.delete(cb);
    },
  } as WireTransport;
  const evidence = new ChannelLivenessEvidence(fakeClock);
  const observed = observeChannel(physical, evidence);
  return {
    model: {
      now: clock.time,
      outstanding: new Set(),
      streakStartedAt: undefined,
      lastInboundAt: clock.time,
      floor: clock.time,
      heardSinceFloor: true,
      nextId: 0,
    },
    real: {
      clock,
      evidence,
      post: (message) => observed.transport.post(message),
      deliver: (message) => messageListeners.forEach((cb) => cb(message)),
      activity: () => activityListeners.forEach((cb) => cb()),
    },
  };
}

describe('Host channel liveness evidence properties', () => {
  it('matches the liveness specification for every sequence of channel events', () => {
    fc.assert(
      fc.property(fc.commands(commands, { maxCommands: 40 }), (cmds) => {
        fc.modelRun(setup, cmds);
      })
    );
  });
});

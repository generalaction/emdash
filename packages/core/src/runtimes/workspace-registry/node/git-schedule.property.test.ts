import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ExecError } from '#services/exec/api';
import {
  GitSchedule,
  isTransientLockError,
  WorktreeWriteLocks,
  type GitWorkTier,
} from './git-schedule';

// Model-based properties of the registry's git budget and worktree writer locks, run as
// fc.commands against the real classes, plus the transient-lock classifier.
//
// P1 (fc.commands): for every sequence of {run(tier, spelling), withRepoHold(spelling),
//   whenIdle(spelling), withWriter(spelling), finish ok/throw} where `spelling` ranges
//   over different spellings of one repository path (`/r/repo`, `/r/repo/`,
//   `/r/x/../repo`, `/r/./repo`, or their Windows forms on Windows), after every command
//   each operation is queued, inside or done, and each whenIdle waiter pending or resolved,
//   exactly as in a model where:
//   - runs start in tier order, first come first served, while running < capacity, and
//     creation/activation also while running < capacity + headroom;
//   - one idle gate per repository, whatever the spelling, counts creation, activation and
//     background runs and holds from start to settle; a waiter resolves when it reaches 0;
//   - one writer queue per repository, whatever the spelling, lets writers in one at a time
//     in order; every slot, gate and lock is returned on success and on throw.
// P2: for every git stderr holding one lock-collision line among any other lines
//   (any amount of output after it), isTransientLockError(ExecError) is true; with no lock
//   line it is false.
//
// Guards:
// - 95a3705d55: the idle gate and writer locks were keyed by the raw path string, so two
//   spellings of one repository/worktree got separate gates and separate writer locks.
// - c51024cc87 (in 4e9f50fec4): lock-retry matched the redacted, truncated
//   ExecError message, so a lock line followed by more than ~2,000 characters of output
//   (or redacted) was not retried.

// Spellings of one repository in the host's own path style: the schedule keys repositories
// by the host's native path identity.
const SPELLINGS =
  process.platform === 'win32'
    ? ['C:\\r\\repo', 'C:\\r\\repo\\', 'C:\\r\\x\\..\\repo', 'c:/r/./repo']
    : ['/r/repo', '/r/repo/', '/r/x/../repo', '/r/./repo'];
const CAPACITY = 1;
const HEADROOM = 1;
const TIERS: GitWorkTier[] = ['creation', 'activation', 'background', 'probe'];

type State = 'queued' | 'inside' | 'done';
type Kind = 'run' | 'hold' | 'writer';

/** What the test sees of one operation: its body was entered, and its promise settled. */
type RealOp = { inside: boolean; settled: boolean; finish?: (ok: boolean) => void };
type Real = {
  schedule: GitSchedule;
  locks: WorktreeWriteLocks;
  ops: RealOp[];
  idles: Array<{ resolved: boolean }>;
};

/**
 * The model: every spelling names one repository, so there is one idle gate and one writer
 * queue. Runs dispatch in tier order, first come first served, up to capacity, with
 * creation and activation allowed into the headroom.
 */
type ModelOp = { kind: Kind; tier?: GitWorkTier; gated: boolean; state: State };
type Model = {
  ops: ModelOp[];
  running: number;
  queues: number[][];
  gate: number;
  idles: boolean[];
  writers: number[];
};

const limitFor = (tier: GitWorkTier) =>
  tier === 'creation' || tier === 'activation' ? CAPACITY + HEADROOM : CAPACITY;

function dispatch(model: Model): void {
  for (const [index, tier] of TIERS.entries()) {
    const queue = model.queues[index]!;
    while (queue.length > 0 && model.running < limitFor(tier)) {
      model.running += 1;
      model.ops[queue.shift()!]!.state = 'inside';
    }
  }
}

function leaveGate(model: Model): void {
  model.gate -= 1;
  if (model.gate === 0) model.idles = model.idles.map(() => true);
}

/** Lets every queued promise reaction run, however long the chain. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function compare(model: Model, real: Real): Promise<void> {
  await settle();
  const realStates = real.ops.map((op) => (op.settled ? 'done' : op.inside ? 'inside' : 'queued'));
  expect(realStates).toEqual(model.ops.map((op) => op.state));
  expect(real.idles.map((idle) => idle.resolved)).toEqual(model.idles);
}

function body(op: RealOp) {
  return () => {
    op.inside = true;
    return new Promise<void>((resolve, reject) => {
      op.finish = (ok) => (ok ? resolve() : reject(new Error('task failed')));
    });
  };
}

function track(op: RealOp, pending: Promise<unknown>): void {
  void pending.catch(() => undefined).finally(() => (op.settled = true));
}

class RunCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly tier: GitWorkTier,
    readonly spelling: string
  ) {}
  check = () => true;
  async run(model: Model, real: Real) {
    const op: RealOp = { inside: false, settled: false };
    real.ops.push(op);
    track(op, real.schedule.run({ tier: this.tier, repository: this.spelling }, body(op)));
    const gated = this.tier !== 'probe';
    if (gated) model.gate += 1;
    const index = model.ops.push({ kind: 'run', tier: this.tier, gated, state: 'queued' }) - 1;
    model.queues[TIERS.indexOf(this.tier)]!.push(index);
    dispatch(model);
    await compare(model, real);
  }
  toString = () => `run(${this.tier}, ${this.spelling})`;
}

class HoldCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly spelling: string) {}
  check = () => true;
  async run(model: Model, real: Real) {
    const op: RealOp = { inside: false, settled: false };
    real.ops.push(op);
    track(op, real.schedule.withRepoHold(this.spelling, body(op)));
    model.gate += 1;
    model.ops.push({ kind: 'hold', gated: true, state: 'inside' });
    await compare(model, real);
  }
  toString = () => `hold(${this.spelling})`;
}

class WriterCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly spelling: string) {}
  check = () => true;
  async run(model: Model, real: Real) {
    const op: RealOp = { inside: false, settled: false };
    real.ops.push(op);
    track(op, real.locks.withWriter(this.spelling, body(op)));
    const index = model.ops.push({ kind: 'writer', gated: false, state: 'queued' }) - 1;
    model.writers.push(index);
    if (model.writers.length === 1) model.ops[index]!.state = 'inside';
    await compare(model, real);
  }
  toString = () => `writer(${this.spelling})`;
}

class IdleCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly spelling: string) {}
  check = () => true;
  async run(model: Model, real: Real) {
    const entry = { resolved: false };
    real.idles.push(entry);
    void real.schedule.whenIdle(this.spelling, 2 ** 30).then(() => (entry.resolved = true));
    model.idles.push(model.gate === 0);
    await compare(model, real);
  }
  toString = () => `whenIdle(${this.spelling})`;
}

class FinishCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly pick: number,
    readonly ok: boolean
  ) {}
  check = (model: Readonly<Model>) => model.ops.some((op) => op.state === 'inside');
  async run(model: Model, real: Real) {
    const inside = model.ops.flatMap((op, index) => (op.state === 'inside' ? [index] : []));
    const index = inside[this.pick % inside.length]!;
    finishInModel(model, index);
    real.ops[index]!.finish!(this.ok);
    await compare(model, real);
  }
  toString = () => `finish(#${this.pick}, ${this.ok ? 'ok' : 'throw'})`;
}

function finishInModel(model: Model, index: number): void {
  const op = model.ops[index]!;
  op.state = 'done';
  if (op.kind === 'run') {
    model.running -= 1;
    dispatch(model);
  }
  if (op.kind === 'writer') {
    model.writers.shift();
    const next = model.writers[0];
    if (next !== undefined) model.ops[next]!.state = 'inside';
  }
  if (op.gated) leaveGate(model);
}

const spellingArb = fc.constantFrom(...SPELLINGS);
const commandsArb = fc.commands(
  [
    fc
      .tuple(fc.constantFrom(...TIERS), spellingArb)
      .map(([tier, spelling]) => new RunCommand(tier, spelling)),
    spellingArb.map((spelling) => new HoldCommand(spelling)),
    spellingArb.map((spelling) => new WriterCommand(spelling)),
    spellingArb.map((spelling) => new IdleCommand(spelling)),
    fc.tuple(fc.nat(7), fc.boolean()).map(([pick, ok]) => new FinishCommand(pick, ok)),
  ],
  { maxCommands: 30 }
);

const LOCK_LINES = [
  "fatal: Unable to create '/r/repo/.git/index.lock': File exists.",
  'error: could not lock config file .git/config: File exists',
  "fatal: cannot lock ref 'refs/heads/main': could not lock ref",
  "error: unable to create '/r/repo/.git/refs/heads/x.lock': File exists.",
];
const noiseLineArb = fc.stringMatching(/^(hint|remote|warning): [a-z ]{20,100}$/);

describe('GitSchedule + WorktreeWriteLocks (fc.commands)', () => {
  it('keeps budget, idle gate and writer exclusion per repository across path spellings', async () => {
    await fc.assert(
      fc.asyncProperty(commandsArb, async (commands) => {
        const real: Real = {
          schedule: new GitSchedule({ capacity: CAPACITY, headroom: HEADROOM }),
          locks: new WorktreeWriteLocks(),
          ops: [],
          idles: [],
        };
        const model: Model = {
          ops: [],
          running: 0,
          queues: TIERS.map(() => []),
          gate: 0,
          idles: [],
          writers: [],
        };
        await fc.asyncModelRun(() => ({ model, real }), commands);
        // Finish whatever is still open, one operation at a time: each finish ends at least
        // one operation, so the generated workload bounds the loop.
        for (let step = 0; step < model.ops.length; step += 1) {
          const index = model.ops.findIndex((op) => op.state === 'inside');
          if (index === -1) break;
          finishInModel(model, index);
          real.ops[index]!.finish!(true);
          await compare(model, real);
        }
        expect(model.ops.every((op) => op.state === 'done')).toBe(true);
        expect(real.idles.every((idle) => idle.resolved)).toBe(true);
      })
    );
  });
});

describe('isTransientLockError (property)', () => {
  it('classifies on git’s raw stderr whatever surrounds the lock line', () => {
    fc.assert(
      fc.property(
        fc.array(noiseLineArb, { maxLength: 5 }),
        fc.option(fc.constantFrom(...LOCK_LINES), { nil: undefined }),
        fc.array(noiseLineArb, { maxLength: 60, size: 'max' }),
        (before, lock, after) => {
          const stderr = [...before, ...(lock ? [lock] : []), ...after].join('\n');
          const error = new ExecError('git', ['worktree', 'add'], 128, '', stderr);
          expect(isTransientLockError(error)).toBe(lock !== undefined);
        }
      )
    );
  });
});

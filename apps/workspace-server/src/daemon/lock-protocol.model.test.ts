import { describe, expect, it } from 'vitest';
import {
  formatLockRecord,
  initialStarter,
  isAbandoned,
  recordedOwnerPid,
  stepLock,
  UNIDENTIFIED_LOCK_MAX_AGE_MS,
  type LockOp,
  type LockResult,
  type LockStarter,
} from './lock-protocol';

// Exhaustive model check of the start lock protocol (`lock-protocol.ts`, driven by
// `lock.ts`). Every op is one atomic step on an in-memory file system with the semantics of
// the real call (link fails on an existing target, rename replaces it, a snapshot reads one
// inode). A breadth-first search visits every interleaving of the starters, including a
// crash of any one starter at any point (n ≤ 3) and a timeout at every retry.
//
// Invariants:
// - safety: at most one live process believes it holds the lock, in every reachable state;
// - liveness: when no live owner exists, from every reachable state some starter can still
//   acquire using ordinary steps only (no crash, no timeout), unless every starter is done;
// - termination: a starter loops only through retry ops, where the real lock checks its
//   deadline (by construction of `stepLock`; the search asserts each loop passes one).

const HOST = 'host:pidns';
const NOW = 10 * UNIDENTIFIED_LOCK_MAX_AGE_MS;
const OLD = NOW - UNIDENTIFIED_LOCK_MAX_AGE_MS - 1;
const YOUNG = NOW - 1_000;
const LOCK = '/run/workspace.sock.lock';
const EXTERNAL_PID = 50;

type Inode = { content: string; mtimeMs: number };
type NewStarter = {
  kind: 'new';
  starter: LockStarter;
  op: LockOp;
  phase: 'acquiring' | 'holding' | 'releasing' | 'finished';
  alive: boolean;
};
type OldStarter = {
  kind: 'old';
  phase: 'trying' | 'writing' | 'holding' | 'releasing' | 'finished';
  fd: number;
  alive: boolean;
};
type Starter = NewStarter | OldStarter;
type State = {
  files: Record<string, number>;
  inodes: Record<number, Inode>;
  nextIno: number;
  starters: Starter[];
  everAcquired: boolean;
  crashes: number;
};

type Scenario = {
  name: string;
  /** Initial lock content and age, or none. */
  lock: { content: string; mtimeMs: number } | null;
  /** The process named by the initial lock: alive (and holding) or not, and its identity. */
  owner: { alive: boolean; identity: string };
  /** Whether that owner holds the lock (a live owner of any format does). */
  liveOwner: boolean;
};

const record = (pid: number, identity: string, id: string) =>
  formatLockRecord({ pid, host: HOST, identity, id });

const scenarios: Scenario[] = [
  { name: '(a) no lock', lock: null, owner: { alive: false, identity: '' }, liveOwner: false },
  {
    name: '(b) live lock',
    lock: { content: record(EXTERNAL_PID, 'id-x', 'X'), mtimeMs: OLD },
    owner: { alive: true, identity: 'id-x' },
    liveOwner: true,
  },
  {
    name: '(c) stale lock, owner dead',
    lock: { content: record(EXTERNAL_PID, 'id-x', 'X'), mtimeMs: YOUNG },
    owner: { alive: false, identity: '' },
    liveOwner: false,
  },
  {
    name: '(c) stale lock, pid reused',
    lock: { content: record(EXTERNAL_PID, 'id-x', 'X'), mtimeMs: YOUNG },
    owner: { alive: true, identity: 'id-other' },
    liveOwner: false,
  },
  {
    name: '(d) old-format lock past the bound',
    lock: { content: `${EXTERNAL_PID}\n`, mtimeMs: OLD },
    owner: { alive: false, identity: '' },
    liveOwner: false,
  },
  {
    name: '(e) old-format lock within the bound',
    lock: { content: `${EXTERNAL_PID}\n`, mtimeMs: YOUNG },
    owner: { alive: true, identity: '' },
    liveOwner: true,
  },
  {
    name: '(f) empty file past the bound',
    lock: { content: '', mtimeMs: OLD },
    owner: { alive: false, identity: '' },
    liveOwner: false,
  },
  {
    name: '(f) empty file within the bound',
    lock: { content: '', mtimeMs: YOUNG },
    owner: { alive: true, identity: '' },
    liveOwner: true,
  },
];

const pidOf = (index: number) => 100 + index;
const namesOf = (index: number) => ({
  lock: LOCK,
  temporary: `${LOCK}.S${index}.tmp`,
  record: record(pidOf(index), `id-${index}`, `S${index}`),
});

type Exploration = {
  states: number;
  transitions: number;
  executionsAcquiring: boolean;
  safetyViolation: string | null;
  livenessViolation: string | null;
  unexpectedResult: string | null;
};

function explore(scenario: Scenario, kinds: Starter['kind'][], maxCrashes: number): Exploration {
  const initial: State = {
    files: {},
    inodes: {},
    nextIno: 1,
    starters: kinds.map((kind, index): Starter => {
      if (kind === 'old') return { kind, phase: 'trying', fd: 0, alive: true };
      const first = stepLock(initialStarter, null, namesOf(index));
      return { kind, starter: first.starter, op: first.op, phase: 'acquiring', alive: true };
    }),
    everAcquired: false,
    crashes: 0,
  };
  if (scenario.lock) {
    initial.files[LOCK] = 1;
    initial.inodes[1] = { ...scenario.lock };
    initial.nextIno = 2;
  }

  const index = new Map<string, number>();
  // Expanded states are dropped; only edges and goal flags are kept for liveness.
  const states: (State | undefined)[] = [];
  const reverse: number[][] = [];
  const goals: number[] = [];
  let acquiring = false;
  let transitions = 0;
  let safetyViolation: string | null = null;
  let unexpectedResult: string | null = null;

  const holders = (state: State) =>
    state.starters.filter(
      (s) =>
        s.alive &&
        (s.phase === 'holding' ||
          s.phase === 'releasing' ||
          (s.kind === 'old' && s.phase === 'writing'))
    ).length + (scenario.liveOwner && state.files[LOCK] === 1 ? 1 : 0);

  const add = (state: State, from: number | null, ordinary: boolean, label: string) => {
    transitions += 1;
    const key = keyOf(state);
    let id = index.get(key);
    if (id === undefined) {
      id = states.length;
      index.set(key, id);
      states.push(state);
      reverse.push([]);
      const active = state.starters.some((s) => s.alive && s.phase !== 'finished');
      if (state.everAcquired || !active) goals.push(id);
      if (state.everAcquired) acquiring = true;
      if (holders(state) > 1 && !safetyViolation) {
        safetyViolation = `${label}: ${JSON.stringify(state)}`;
      }
    }
    if (from !== null && ordinary) reverse[id]!.push(from);
  };

  add(initial, null, true, 'initial');
  for (let current = 0; current < states.length; current += 1) {
    const state = states[current]!;
    states[current] = undefined;
    state.starters.forEach((starter, i) => {
      if (!starter.alive || starter.phase === 'finished') return;
      for (const next of successors(scenario, state, i)) {
        if (next.unexpected && !unexpectedResult) {
          unexpectedResult = `${next.unexpected} at ${JSON.stringify(state)}`;
        }
        add(next.state, current, next.ordinary, `starter ${i}`);
      }
      if (state.crashes < maxCrashes) {
        const crashed = clone(state);
        crashed.starters[i]!.alive = false;
        crashed.crashes += 1;
        add(crashed, current, false, `crash ${i}`);
      }
    });
  }

  // Liveness: every state reaches a goal through ordinary steps.
  let livenessViolation: string | null = null;
  if (!scenario.liveOwner && kinds.every((kind) => kind === 'new')) {
    const reached = new Uint8Array(states.length);
    const queue = [...goals];
    for (const id of queue) reached[id] = 1;
    for (let head = 0; head < queue.length; head += 1) {
      for (const from of reverse[queue[head]!]!) {
        if (!reached[from]) {
          reached[from] = 1;
          queue.push(from);
        }
      }
    }
    const stuck = reached.indexOf(0);
    if (stuck >= 0) livenessViolation = `state ${stuck} cannot reach an acquisition`;
  }

  return {
    states: states.length,
    transitions,
    executionsAcquiring: acquiring,
    safetyViolation,
    livenessViolation,
    unexpectedResult,
  };
}

type Successor = { state: State; ordinary: boolean; unexpected?: string };

function successors(scenario: Scenario, state: State, i: number): Successor[] {
  const starter = state.starters[i]!;
  if (starter.kind === 'old') return oldSuccessors(state, i, starter);

  const next = clone(state);
  const self = next.starters[i] as NewStarter;
  const names = namesOf(i);
  if (self.phase === 'holding') {
    // Release: re-read the lock, then remove it only if it still holds this record.
    self.phase = 'releasing';
    return [{ state: next, ordinary: true }];
  }
  if (self.phase === 'releasing') {
    const ino = next.files[LOCK];
    if (ino !== undefined && next.inodes[ino]!.content === names.record) delete next.files[LOCK];
    self.phase = 'finished';
    return [{ state: next, ordinary: true }];
  }

  const { op } = self;
  if (op.type === 'acquired') {
    self.phase = 'holding';
    next.everAcquired = true;
    return [{ state: next, ordinary: true }];
  }
  if (op.type === 'failed') {
    self.phase = 'finished';
    return [{ state: next, ordinary: true }];
  }
  if (op.type === 'retry') {
    return (['continue', 'timeout'] as const).map((result) => {
      const branch = clone(next);
      const unexpected = advance(branch.starters[i] as NewStarter, result, names);
      return { state: branch, ordinary: result === 'continue', unexpected };
    });
  }
  const unexpected = advance(self, applyOp(scenario, next, op), names);
  return [{ state: next, ordinary: true, unexpected }];
}

/** Steps a starter; reports a step that only a broken protocol could take. */
function advance(
  self: NewStarter,
  result: LockResult,
  names: ReturnType<typeof namesOf>
): string | undefined {
  const before = self.starter.pc;
  const next = stepLock(self.starter, result, names);
  self.starter = next.starter;
  self.op = next.op;
  const after = next.starter.pc;
  if (next.op.type === 'failed' && before !== 'gaveUp') return `failed from ${before}`;
  if (before === 'verifyReplaced' && after === 'gaveUp') return 'lock replaced after takeover';
  if (before === 'verifyLinked' && after === 'retried') return 'lock replaced after link';
  return undefined;
}

function applyOp(scenario: Scenario, state: State, op: LockOp): LockResult {
  const { files, inodes } = state;
  switch (op.type) {
    case 'create': {
      if (files[op.path] !== undefined) return 'exists';
      files[op.path] = newInode(state, op.content ?? '');
      return 'ok';
    }
    case 'link': {
      const ino = files[op.path];
      if (ino === undefined) return 'missing';
      if (files[op.to!] !== undefined) return 'exists';
      files[op.to!] = ino;
      return 'ok';
    }
    case 'rename': {
      const ino = files[op.path];
      if (ino === undefined) return 'missing';
      delete files[op.path];
      files[op.to!] = ino;
      return 'ok';
    }
    case 'unlink': {
      if (files[op.path] === undefined) return 'missing';
      delete files[op.path];
      return 'ok';
    }
    case 'snapshot': {
      const ino = files[op.path];
      return ino === undefined ? null : { ino, ...inodes[ino]! };
    }
    case 'judge': {
      const pid = recordedOwnerPid(op.content, HOST);
      const owner = pid === null ? null : ownerState(scenario, state, pid);
      return isAbandoned(op.content, op.mtimeMs, { host: HOST, now: NOW }, owner)
        ? 'abandoned'
        : 'held';
    }
    default:
      throw new TypeError(`Unexpected op ${op.type}`);
  }
}

function ownerState(scenario: Scenario, state: State, pid: number) {
  if (pid === EXTERNAL_PID) {
    return {
      alive: scenario.owner.alive,
      identity: scenario.owner.alive ? scenario.owner.identity || null : null,
    };
  }
  const alive = state.starters[pid - 100]?.alive ?? false;
  return { alive, identity: alive ? `id-${pid - 100}` : null };
}

/** An older server: `open(lock, 'wx')`, then write its pid; release unlinks unconditionally. */
function oldSuccessors(state: State, i: number, starter: OldStarter): Successor[] {
  const next = clone(state);
  const self = next.starters[i] as OldStarter;
  switch (starter.phase) {
    case 'trying': {
      if (next.files[LOCK] === undefined) {
        self.fd = newInode(next, '');
        next.files[LOCK] = self.fd;
        self.phase = 'writing';
        next.everAcquired = true;
        return [{ state: next, ordinary: true }];
      }
      const gaveUp = clone(state);
      (gaveUp.starters[i] as OldStarter).phase = 'finished';
      return [
        { state: next, ordinary: true },
        { state: gaveUp, ordinary: false },
      ];
    }
    case 'writing':
      next.inodes[self.fd]!.content = `${pidOf(i)}\n`;
      self.phase = 'holding';
      return [{ state: next, ordinary: true }];
    case 'holding':
      self.phase = 'releasing';
      return [{ state: next, ordinary: true }];
    case 'releasing':
      delete next.files[LOCK];
      self.phase = 'finished';
      return [{ state: next, ordinary: true }];
    default:
      return [];
  }
}

function newInode(state: State, content: string): number {
  const ino = state.nextIno;
  state.nextIno += 1;
  state.inodes[ino] = { content, mtimeMs: NOW };
  return ino;
}

function clone(state: State): State {
  return structuredClone(state);
}

/**
 * The state up to renaming starters: starters are interchangeable, so states that differ
 * only by which starter is which are explored once. Starters are ordered by their state with
 * every starter name blanked, then renamed by that order everywhere they appear.
 */
function keyOf(state: State): string {
  const names = /S(\d)|\b10(\d)\b|id-(\d)/g;
  const signatures = state.starters.map((s) => JSON.stringify(s).replace(names, '?'));
  const order = signatures
    .map((_, i) => i)
    .sort((a, b) => signatures[a]!.localeCompare(signatures[b]!));
  const rank: number[] = [];
  order.forEach((starter, position) => (rank[starter] = position));
  const rename = (text: string) =>
    text.replace(names, (_match, s?: string, pid?: string, id?: string) =>
      s !== undefined ? `S${rank[+s]}` : pid !== undefined ? `10${rank[+pid]}` : `id-${rank[+id!]}`
    );
  const live = new Set<number>(Object.values(state.files));
  for (const s of state.starters) if (s.kind === 'old' && s.fd > 0) live.add(s.fd);
  const inodes = [...live]
    .sort((a, b) => a - b)
    .map((ino) => [ino, rename(state.inodes[ino]!.content), state.inodes[ino]!.mtimeMs]);
  const files = Object.entries(state.files)
    .map(([path, ino]) => `${rename(path)}=${ino}`)
    .sort();
  const starters = order.map((i) => rename(JSON.stringify(state.starters[i])));
  return JSON.stringify([
    files,
    inodes,
    state.nextIno,
    starters,
    state.everAcquired,
    state.crashes,
  ]);
}

// The default run stays small; LOCK_MODEL_FULL=1 adds the larger bounds (about 10 minutes).
const FULL = Boolean(process.env.LOCK_MODEL_FULL);
const configurations: { starters: Starter['kind'][]; maxCrashes: number }[] = [
  { starters: ['new', 'new'], maxCrashes: 2 },
  { starters: ['new', 'new', 'new'], maxCrashes: FULL ? 2 : 0 },
  { starters: ['new', 'new', 'old'], maxCrashes: FULL ? 1 : 0 },
  ...(FULL
    ? [
        { starters: ['new', 'new', 'new', 'new'] as Starter['kind'][], maxCrashes: 1 },
        { starters: ['new', 'new', 'new', 'old'] as Starter['kind'][], maxCrashes: 1 },
      ]
    : []),
];

describe('start lock protocol, every interleaving', () => {
  for (const { starters, maxCrashes } of configurations) {
    describe(`${starters.join('+')} starters, up to ${maxCrashes} crashes`, () => {
      it.each(scenarios.map((scenario) => [scenario.name, scenario] as const))(
        '%s',
        (_name, scenario) => {
          const result = explore(scenario, starters, maxCrashes);
          if (process.env.LOCK_MODEL_REPORT) {
            process.stdout.write(
              `${starters.join('+')}\t${maxCrashes}\t${scenario.name}\t${result.states}\t${result.transitions}\n`
            );
          }
          expect(result.safetyViolation).toBeNull();
          expect(result.livenessViolation).toBeNull();
          expect(result.unexpectedResult).toBeNull();
          // A live owner keeps every starter out; otherwise some interleaving acquires.
          expect(result.executionsAcquiring).toBe(!scenario.liveOwner);
        },
        600_000
      );
    });
  }
});

/**
 * The start lock protocol as a step machine, so the real lock (`lock.ts`) and the
 * exhaustive model test drive the same transitions. Each op is one file-system call with
 * that call's atomicity:
 *
 * - A lock file is published only with `link(temporary, lock)`: it never exists without
 *   its full owner record, and `link` fails if the lock exists.
 * - An abandoned lock is replaced only by the holder of a reclaim gate for that lock's
 *   inode (`link(temporary, gate)`), after re-reading that the lock is still the same file
 *   with the same record, and only with `rename(temporary, lock)`, which never leaves the
 *   lock name absent. A gate whose holder died is skipped by taking the next gate number.
 */

/**
 * A lock whose owner can't be identified (written by an older server, by another machine
 * sharing this home directory, or an older server's lock caught mid-write) counts as
 * abandoned once its file is this old. A start holds the lock for a few seconds.
 */
export const UNIDENTIFIED_LOCK_MAX_AGE_MS = 2 * 60_000;
/** Reclaim gates tried per abandoned lock; each one skipped means a taker died mid-takeover. */
export const MAX_RECLAIM_GATES = 16;

export type LockRecord = { pid: number; host: string; identity: string; id: string };
export type FileSnapshot = { ino: number; content: string; mtimeMs: number };
/** What is known about a recorded owner pid right now; null when the record names none here. */
export type OwnerState = { alive: boolean; identity: string | null };

export type LockOp =
  | { type: 'create' | 'link' | 'rename' | 'unlink'; path: string; to?: string; content?: string }
  | { type: 'snapshot'; path: string }
  | { type: 'judge'; content: string; mtimeMs: number }
  | { type: 'retry'; sleep: boolean }
  | { type: 'acquired' | 'failed' };

/** File ops: ok/exists/missing. snapshot: the file or null. judge: abandoned/held. retry. */
export type LockResult =
  | 'ok'
  | 'exists'
  | 'missing'
  | 'abandoned'
  | 'held'
  | 'continue'
  | 'timeout'
  | FileSnapshot
  | null;

export type LockStarter = {
  pc:
    | 'begin'
    | 'created'
    | 'linked'
    | 'verifyLinked'
    | 'cleanedLinked'
    | 'judgeLock'
    | 'judged'
    | 'gated'
    | 'judgeGate'
    | 'gateJudged'
    | 'recheck'
    | 'droppedGate'
    | 'replaced'
    | 'verifyReplaced'
    | 'cleanedReplaced'
    | 'retried'
    | 'gaveUp'
    | 'done';
  victim: { ino: number; content: string } | null;
  gate: number;
};

export type LockNames = { lock: string; temporary: string; record: string };

export const initialStarter: LockStarter = { pc: 'begin', victim: null, gate: 0 };

export function formatLockRecord(record: LockRecord): string {
  return `${record.pid}\n${record.host}\n${record.identity}\n${record.id}\n`;
}

export function parseLockRecord(content: string): LockRecord | null {
  const [pid = '', host, identity, id, end] = content.split('\n');
  if (!/^\d+$/.test(pid) || !host || !identity || !id || end !== '') return null;
  return { pid: Number(pid), host, identity, id };
}

/** The pid whose liveness decides the lock, if the record is complete and from this host. */
export function recordedOwnerPid(content: string, host: string): number | null {
  const record = parseLockRecord(content);
  return record && record.host === host ? record.pid : null;
}

export function isAbandoned(
  content: string,
  mtimeMs: number,
  context: { host: string; now: number },
  owner: OwnerState | null
): boolean {
  const record = parseLockRecord(content);
  if (record && record.host === context.host && owner) {
    if (!owner.alive) return true;
    if (owner.identity !== null) return owner.identity !== record.identity;
  }
  return context.now - mtimeMs > UNIDENTIFIED_LOCK_MAX_AGE_MS;
}

export function reclaimGatePath(lock: string, ino: number, gate: number): string {
  return `${lock}.reclaim-${ino}-${gate}`;
}

/** Feeds the result of the previous op and returns the next op. */
export function stepLock(
  starter: LockStarter,
  result: LockResult,
  names: LockNames
): { starter: LockStarter; op: LockOp } {
  const { lock, temporary, record } = names;
  const at = (pc: LockStarter['pc'], op: LockOp, change: Partial<LockStarter> = {}) => ({
    starter: { ...starter, ...change, pc },
    op,
  });
  const failed = at('done', { type: 'failed' });
  const retry = (sleep: boolean) =>
    at('retried', { type: 'retry', sleep }, { victim: null, gate: 0 });
  const snapshot = isSnapshot(result) ? result : null;
  const gatePath = starter.victim ? reclaimGatePath(lock, starter.victim.ino, starter.gate) : '';

  switch (starter.pc) {
    case 'begin':
      return at('created', { type: 'create', path: temporary, content: record });
    case 'created':
    case 'retried':
      if (result === 'timeout') return at('gaveUp', { type: 'unlink', path: temporary });
      if (result !== 'ok' && result !== 'continue') return failed;
      return at('linked', { type: 'link', path: temporary, to: lock });
    case 'linked':
      if (result === 'ok') return at('verifyLinked', { type: 'snapshot', path: lock });
      return result === 'exists' ? at('judgeLock', { type: 'snapshot', path: lock }) : failed;
    case 'verifyLinked':
      if (snapshot?.content !== record) return retry(true);
      return at('cleanedLinked', { type: 'unlink', path: temporary });
    case 'judgeLock':
      if (!snapshot) return retry(false);
      return at(
        'judged',
        { type: 'judge', content: snapshot.content, mtimeMs: snapshot.mtimeMs },
        { victim: { ino: snapshot.ino, content: snapshot.content } }
      );
    case 'judged':
    case 'gateJudged': {
      if (result !== 'abandoned') return retry(true);
      const gate = starter.pc === 'judged' ? 0 : starter.gate + 1;
      if (!starter.victim || gate >= MAX_RECLAIM_GATES) return retry(true);
      const path = reclaimGatePath(lock, starter.victim.ino, gate);
      return at('gated', { type: 'link', path: temporary, to: path }, { gate });
    }
    case 'gated':
      if (result === 'ok') return at('recheck', { type: 'snapshot', path: lock });
      return result === 'exists' ? at('judgeGate', { type: 'snapshot', path: gatePath }) : failed;
    case 'judgeGate':
      if (!snapshot) return retry(false);
      return at('gateJudged', {
        type: 'judge',
        content: snapshot.content,
        mtimeMs: snapshot.mtimeMs,
      });
    case 'recheck':
      if (
        snapshot &&
        snapshot.ino === starter.victim?.ino &&
        snapshot.content === starter.victim.content
      ) {
        return at('replaced', { type: 'rename', path: temporary, to: lock });
      }
      return at('droppedGate', { type: 'unlink', path: gatePath });
    case 'droppedGate':
      return retry(false);
    case 'replaced':
      return result === 'ok' ? at('verifyReplaced', { type: 'snapshot', path: lock }) : failed;
    case 'verifyReplaced':
      // A mismatch can't happen while the protocol holds; never claim the lock then.
      if (snapshot?.content !== record) return at('gaveUp', { type: 'unlink', path: gatePath });
      return at('cleanedReplaced', { type: 'unlink', path: gatePath });
    case 'cleanedLinked':
    case 'cleanedReplaced':
      return at('done', { type: 'acquired' });
    case 'gaveUp':
    case 'done':
      return failed;
  }
}

function isSnapshot(result: LockResult): result is FileSnapshot {
  return typeof result === 'object' && result !== null;
}

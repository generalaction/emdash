import type { z } from 'zod';
import type { LiveSnapshot, LiveUpdate } from '../../api/channel';
import type { LiveFollowerApplyResult, LiveMaterializer } from '../follower';
import type { Patch } from '../state/immer-setup';
import { applyPatchesSafely, assertPatchShape } from '../state/patch-safety';

/**
 * Local storage for a replicated live state.
 *
 * The data and patches come from the peer. `reset` receives a structured clone the store may
 * keep. `apply` must use own-property semantics, as `applyPatchesSafely` does: follow own
 * properties only and define keys rather than assign them, so a key named `__proto__` stays
 * inert data. Immer's `applyPatches` does not meet this for patch values.
 */
export interface StateStore<T> {
  reset(data: T): void;
  apply(patches: Patch[]): T;
  current(): T;
  serialize(): T;
}

export function createPlainStore<T>(): StateStore<T> {
  let ready = false;
  let value: T | undefined;

  return {
    reset(data) {
      ready = true;
      value = structuredClone(data);
    },
    apply(patches) {
      if (!ready) throw new Error('StateStore has not been seeded');
      const next = applyPatchesSafely(value as T, patches);
      value = next;
      return next;
    },
    current() {
      if (!ready) throw new Error('StateStore has not been seeded');
      return value as T;
    },
    serialize() {
      if (!ready) throw new Error('StateStore has not been seeded');
      return value as T;
    },
  };
}

export function createStateMaterializer<T>(
  store: StateStore<T>,
  schema?: z.ZodType<T>
): LiveMaterializer<T> {
  return {
    seed(snapshot: LiveSnapshot<T>) {
      // The snapshot comes from the peer and, over in-process transports, may be the peer's own
      // object. Hand every store, including a caller-supplied one, a private structured clone:
      // plain objects and arrays with own data properties only, nothing shared with the source.
      store.reset(structuredClone(snapshot.data));
    },
    apply(update: LiveUpdate): LiveFollowerApplyResult {
      try {
        // The delta comes from the peer, which may be an untrusted remote host. Refuse a
        // malformed batch before any store sees it; stores refuse what they cannot apply as
        // data. Either way the follower resyncs from a snapshot instead of keeping a partial
        // apply.
        assertPatchShape(update.delta);
        store.apply(update.delta);
        if (!schema || readNodeEnv() === 'production') return { ok: true };
        const parsed = schema.safeParse(store.serialize());
        return parsed.success
          ? { ok: true }
          : { ok: false, reason: 'validation', details: { error: parsed.error } };
      } catch (error) {
        return { ok: false, reason: 'patch-failed', details: { error } };
      }
    },
  };
}

// Structural declaration keeps this browser-reachable file free of node
// ambient types; the typeof guard already handles environments without it.
declare const process: { env: Record<string, string | undefined> } | undefined;

function readNodeEnv(): string | undefined {
  return typeof process !== 'undefined' ? process.env['NODE_ENV'] : undefined;
}

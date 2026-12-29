import { createScope, type Scope } from '@emdash/shared/concurrency';
import type { Clock } from '@emdash/shared/scheduling';
import type { LiveModelClientHandle, MutationCallOptions } from '../../api/client';
import type { LiveModelDef, LiveModelKey, LiveModelStates, LiveStateData } from '../../api/define';
import {
  createLiveModelReplicaCache,
  type LiveModelReplicaCacheOptions,
  type ReplicaInstance,
  type ReplicaMutations,
  type ReplicaState,
} from '../../live/replica';
import { cell, family, peek, type Cell, type Family, type Readable } from '../core';

type StateName<Group extends LiveModelDef> = Extract<keyof LiveModelStates<Group>, string>;

export type RemoteState<T> = Readable<T | undefined> & {
  refresh(): Promise<void>;
};

type RemoteStates<Group extends LiveModelDef> = {
  [Name in StateName<Group>]: RemoteState<LiveStateData<LiveModelStates<Group>[Name]>>;
};

export type RemoteMember<Group extends LiveModelDef> = {
  states: RemoteStates<Group>;
  mutations: ReplicaMutations<Group>;
};

export type RemoteModel<Group extends LiveModelDef> = Family<
  LiveModelKey<Group>,
  RemoteMember<Group>
>;

export type RemoteOptions<Group extends LiveModelDef> = LiveModelReplicaCacheOptions<Group> & {
  scope?: Scope;
  clock?: Clock;
};

export function remote<Group extends LiveModelDef>(
  contract: Group,
  client: LiveModelClientHandle<Group>,
  options: RemoteOptions<Group> = {}
): RemoteModel<Group> {
  const scope = options.scope
    ? options.scope.child(`remote:${contract.id}`)
    : createScope({ label: `remote:${contract.id}` });
  const replica = createLiveModelReplicaCache(contract, client, options);
  scope.add(() => replica.dispose());

  return family(
    (key: LiveModelKey<Group>, scope) => {
      const stateCells: Record<string, Cell<unknown>> = {};
      const remoteStates: Record<string, RemoteState<unknown>> = {};
      const mutations: Record<string, unknown> = {};
      function attach(): Attachment<Group> {
        const attachmentScope = scope.child('attachment');
        const lease = replica.acquire(key);
        attachmentScope.add(() => lease.release());
        const ready = lease
          .ready()
          .then((instance) => {
            for (const [name, state] of Object.entries(instance.states)) {
              const target = stateCells[name];
              if (!target) continue;
              const replicaState = state as ReplicaState<unknown>;
              // Opened on a value already too large to transfer: an error until a value fits,
              // with the subscriptions below in place so that value arrives.
              if (replicaState.error) {
                target.set(peek(target), { status: 'error', error: replicaState.error });
              } else {
                target.set(replicaState.current(), {
                  status: 'live',
                  generation: replicaState.cursor?.generation,
                });
              }
              attachmentScope.add(
                replicaState.onChange((value, meta) => {
                  target.set(value, {
                    status: 'live',
                    generation: replicaState.cursor?.generation,
                    mutationIds: meta.kind === 'update' ? meta.mutationIds : undefined,
                  });
                })
              );
              // The value is too large to transfer: shown as an error until a value that fits.
              attachmentScope.add(
                replicaState.onError((error) =>
                  target.set(peek(target), { status: 'error', error })
                )
              );
            }
            return instance;
          })
          .catch((error: unknown) => {
            current.failed = true;
            for (const target of Object.values(stateCells)) {
              target.set(peek(target), {
                status: 'error',
                error,
              });
            }
            throw error;
          });
        // The cells show the failure when no caller is waiting for this attachment.
        ready.catch(() => {});
        const current: Attachment<Group> = { scope: attachmentScope, ready, failed: false };
        return current;
      }

      /**
       * The live replica instance, attaching again first if the last attachment failed. An
       * attachment already in flight may have started while the upstream was unavailable, so a
       * caller that joins one that fails attaches again too, once; callers that joined the same
       * one share the next.
       */
      async function connected(): Promise<{ instance: ReplicaInstance<Group>; fresh: boolean }> {
        const joined = attachment;
        if (!joined.failed) {
          try {
            return { instance: await joined.ready, fresh: false };
          } catch (error) {
            if (scope.disposed) throw error;
          }
        }
        if (attachment === joined) {
          void joined.scope.dispose();
          for (const target of Object.values(stateCells)) {
            target.set(peek(target), { status: 'loading' });
          }
          attachment = attach();
        }
        return { instance: await attachment.ready, fresh: true };
      }

      for (const name of Object.keys(contract.states)) {
        const state = cell<unknown>(undefined, {
          name: `${contract.id}.${name}`,
        });
        state.set(undefined, { status: 'loading', notify: false });
        stateCells[name] = state;
        remoteStates[name] = withRefresh(state, async () => {
          const { instance, fresh } = await connected();
          if (fresh) return;
          await (
            instance.states[name as keyof typeof instance.states] as {
              refresh(): Promise<void>;
            }
          ).refresh();
        });
      }
      for (const name of Object.keys(contract.mutations)) {
        mutations[name] = async (input: unknown, options: MutationCallOptions = {}) => {
          const { instance } = await connected();
          return await instance.mutations[name as keyof ReplicaMutations<Group>](
            input as never,
            options
          );
        };
      }
      let attachment = attach();

      return {
        states: remoteStates as unknown as RemoteStates<Group>,
        mutations: mutations as ReplicaMutations<Group>,
      };
    },
    {
      lingerMs: options.lingerMs,
      clock: options.clock,
      scope,
      name: `remote:${contract.id}`,
    }
  );
}

type Attachment<Group extends LiveModelDef> = {
  scope: Scope;
  /** Settles after the cells (and `failed`) show the outcome, so a retry is not overwritten. */
  ready: Promise<ReplicaInstance<Group>>;
  failed: boolean;
};

function withRefresh<T>(state: Cell<T | undefined>, refresh: () => Promise<void>): RemoteState<T> {
  return Object.assign(state, { refresh }) as RemoteState<T>;
}

import type {
  ContractClient,
  EventStreamClientHandle,
  EventStreamSubscribeOptions,
  FileUploadCallOptions,
  LiveClientHandle,
  LiveJobClientHandle,
  LiveLogClientHandle,
  LiveModelClientHandle,
  MutationCallOptions,
  ProcedureCallOptions,
} from '../api/client';
import type { Contract, ContractDefinitions } from '../api/define';
import { isEndpointDef } from '../api/define';
import { WireError } from '../api/protocol';
import { encodeTopic } from '../api/topics';

/**
 * A queueing (VS Code barrier style) view over a client that is not available
 * yet. Every endpoint waits for the readiness promise internally, so callers
 * can issue calls before the backing worker or connection exists: early calls
 * queue on the readiness promise and complete once it resolves, and a
 * readiness failure (for example a worker spawn error) rejects every queued
 * and future call with that failure by default. With retryReadinessOnFailure,
 * a later call can start another readiness attempt; concurrent calls share
 * that attempt. Successful readiness stays cached, and procedure failures do
 * not invalidate it. No artificial timeout is introduced — the readiness
 * promise's own lifecycle decides when queued calls settle.
 *
 * Live endpoint handles are constructed synchronously with their canonical
 * topics (the same `encodeTopic` scheme the real client uses); only their
 * traffic (snapshot/attach/subscribe/mutate) awaits readiness.
 */
export function queuedClient<Defs extends ContractDefinitions>(
  contract: Contract<Defs>,
  ready: () => Promise<ContractClient<Defs>>,
  options: { retryReadinessOnFailure?: boolean } = {}
): ContractClient<Defs> {
  let memo: Promise<ContractClient<Defs>> | undefined;
  const getReady = (): Promise<ContractClient<Defs>> => {
    if (!memo) {
      memo = ready();
      if (options.retryReadinessOnFailure) {
        memo = memo.catch((error: unknown) => {
          memo = undefined;
          throw error;
        });
      }
    }
    return memo;
  };
  return buildQueuedContractClient(
    contract,
    [],
    getReady as () => Promise<unknown>
  ) as ContractClient<Defs>;
}

type AnyClientEntry = Record<string, unknown>;

function buildQueuedContractClient(
  contract: ContractDefinitions,
  path: string[],
  ready: () => Promise<unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(contract)) {
    const entryPath = [...path, name];
    if (!isEndpointDef(def)) {
      result[name] = buildQueuedContractClient(def, entryPath, ready);
      continue;
    }

    const leaf = (callOptions?: QueueCallOptions): Promise<unknown> =>
      waitForReady(ready, callOptions).then((client) => resolvePath(client, entryPath));

    switch (def.kind) {
      case 'procedure':
      case 'downloadFile':
        result[name] = (input: unknown, options?: ProcedureCallOptions) =>
          leaf(options).then((fn) =>
            (fn as (i: unknown, o?: ProcedureCallOptions) => unknown)(input, options)
          );
        break;
      case 'uploadFile':
        result[name] = (input: unknown, file: unknown, options?: FileUploadCallOptions) =>
          leaf(options).then((fn) =>
            (fn as (i: unknown, f: unknown, o?: FileUploadCallOptions) => unknown)(
              input,
              file,
              options
            )
          );
        break;
      case 'liveLog': {
        const handle: LiveLogClientHandle = {
          kind: 'liveLogClientHandle',
          def,
          handle: (key) =>
            queuedLiveHandle(encodeTopic(def.id, key), async (signal) =>
              ((await leaf({ signal })) as LiveLogClientHandle).handle(key)
            ),
        };
        result[name] = handle;
        break;
      }
      case 'eventStream': {
        const handle: EventStreamClientHandle = {
          kind: 'eventStreamClientHandle',
          def,
          handle: (key) =>
            queuedLiveHandle(encodeTopic(def.id, key), async (signal) =>
              ((await leaf({ signal })) as EventStreamClientHandle).handle(key)
            ),
          subscribe: async (key, options: EventStreamSubscribeOptions) =>
            await ((await leaf(options)) as EventStreamClientHandle).subscribe(key, options),
        };
        result[name] = handle;
        break;
      }
      case 'liveJob': {
        const handle: LiveJobClientHandle = {
          kind: 'liveJobClientHandle',
          def,
          start: async (input) => await ((await leaf()) as LiveJobClientHandle).start(input),
          cancel: async (jobId) => {
            await ((await leaf()) as LiveJobClientHandle).cancel(jobId);
          },
          handle: (jobId) =>
            queuedLiveHandle(encodeTopic(def.id, { jobId }), async (signal) =>
              ((await leaf({ signal })) as LiveJobClientHandle).handle(jobId)
            ),
        };
        result[name] = handle;
        break;
      }
      case 'liveModel': {
        const handle = {
          kind: 'liveModelClientHandle',
          def,
          state: (key: unknown, stateName: string) =>
            queuedLiveHandle(encodeTopic(def.states[stateName].id, key), async (signal) =>
              (
                (await leaf({ signal })) as {
                  state(key: unknown, name: string): LiveClientHandle;
                }
              ).state(key, stateName)
            ),
          mutate: async (
            mutationName: string,
            envelope: { key: unknown; input: unknown; mutationId?: string },
            options?: MutationCallOptions
          ) =>
            await (
              (await leaf(options)) as {
                mutate(
                  name: string,
                  envelope: { key: unknown; input: unknown; mutationId?: string },
                  options?: MutationCallOptions
                ): Promise<unknown>;
              }
            ).mutate(mutationName, envelope, options),
        };
        result[name] = handle as unknown as LiveModelClientHandle;
        break;
      }
    }
  }
  return result;
}

function queuedLiveHandle<T>(
  topic: string,
  getHandle: (signal?: AbortSignal) => Promise<LiveClientHandle<T>>
): LiveClientHandle<T> {
  return {
    topic,
    snapshot: async () => await (await getHandle()).snapshot(),
    attach: async (push, options) => await (await getHandle(options?.signal)).attach(push, options),
    asLiveSource() {
      return {
        snapshot: async () => await (await getHandle()).snapshot(),
        subscribe: async (cb, options) =>
          await (await getHandle(options?.signal)).asLiveSource().subscribe(cb, options),
      };
    },
  };
}

type QueueCallOptions = { signal?: AbortSignal; timeoutMs?: number };

function waitForReady(
  ready: () => Promise<unknown>,
  options: QueueCallOptions | undefined
): Promise<unknown> {
  let pending: Promise<unknown>;
  try {
    pending = ready();
  } catch (error) {
    pending = Promise.reject(error);
  }
  pending.catch(() => {});
  const timeoutMs = options?.timeoutMs;
  if (!options?.signal && !(timeoutMs !== undefined && timeoutMs > 0)) return pending;

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options?.signal?.removeEventListener('abort', abort);
      callback();
    };
    const abort = (): void =>
      finish(() => reject(new WireError('CANCELLED', 'Queued call cancelled before readiness')));
    if (options?.signal?.aborted) return abort();
    options?.signal?.addEventListener('abort', abort, { once: true });
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(
        () =>
          finish(() => reject(new WireError('TIMEOUT', 'Queued call timed out before readiness'))),
        timeoutMs
      );
    }
    pending.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error))
    );
  });
}

function resolvePath(client: unknown, path: string[]): unknown {
  let current: unknown = client;
  for (const segment of path) {
    current = (current as AnyClientEntry)[segment];
  }
  return current;
}

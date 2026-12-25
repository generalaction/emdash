import { toSerializedError, type Unsubscribe } from '@emdash/shared';
import { getCurrentLogger, runWithLogger, type Logger } from '@emdash/shared/logger';
import { systemClock, type Clock, type TimerHandle } from '@emdash/shared/scheduling';
import {
  createBlobConsumer,
  createBlobProducer,
  createWireFile,
  type BlobConsumer,
  type BlobProducer,
} from './blob-channel';
import { isDownloadFileOpenResult } from './blob-channel';
import { trimLiveLogSnapshot, type LiveSnapshot, type LiveSource } from './channel';
import type { Controller } from './controller';
import type { WireInstrumentation } from './instrumentation';
import {
  createOutboundScheduler,
  type OutboundScheduler,
  type OutboundSchedulerOptions,
} from './outbound-scheduler';
import {
  capSerializedError,
  isWireError,
  serializeWireError,
  WireError,
  type WireMessage,
  type WireTransport,
} from './protocol';
import { formatStructuredCloneFailure, isStructuredCloneError } from './structured-clone';

export type ServeOptions = {
  instrumentation?: WireInstrumentation;
  logger?: Logger;
  /** Limits for the outbound queue used over transports with backpressure (`outbound`). */
  outbound?: Omit<OutboundSchedulerOptions, 'onDrop'> & { resyncLogTailBytes?: number };
  /** Times rechecks of live values too large to send; defaults to the system clock. */
  clock?: Clock;
};

/**
 * Checking whether a too-large live value fits again costs a full encode. At most one check runs
 * per interval: at least this long, and nine times the last encode's cost (so checks take at most
 * a tenth of the time), but never longer than the maximum, the longest a value that fits again may
 * wait to be shown. Only the encode is measured, not the wait for the source's snapshot (a slow
 * read or a suspended machine must not lengthen the interval). A change during the interval gets a
 * trailing check at its end, so a value that shrank is never missed.
 */
const TOO_LARGE_RECHECK_MIN_INTERVAL_MS = 1_000;
const TOO_LARGE_RECHECK_MAX_INTERVAL_MS = 15_000;

/** The system scheduler with a monotonic `now()`, for measuring and spacing rechecks. */
const monotonicClock: Clock = { ...systemClock, now: () => performanceNow() };

/**
 * The resync after a dropped log backlog gets this much of the log's retained tail. Enough to
 * repaint a full screen many times over, but a fraction of the 1 MiB a full snapshot carries, so
 * resyncs do not become the new backlog on a slow link.
 */
export const RESYNC_LOG_TAIL_BYTES = 128 * 1024;

type ServerAttachment = {
  topic: string;
  attachId: string;
  signal: AbortSignal;
  ready: Promise<void>;
  unsubscribe?: Unsubscribe;
  release: () => Promise<void>;
  disposed: boolean;
  /** The topic's value is too large for one frame: no updates until it fits (see stopTooLarge). */
  tooLarge?: boolean;
  checking?: boolean;
  checkAgain?: boolean;
  /** No recheck before this time (see TOO_LARGE_RECHECK_MIN_INTERVAL_MS); its timer, if waiting. */
  nextCheckAt?: number;
  recheckTimer?: TimerHandle;
  /** Changes held back while too large: a snapshot is fresh only if none came after it. */
  heldChanges?: number;
};

/**
 * A log text this long (UTF-16 units) cannot fit a 16 MiB frame however it escapes (6 bytes per
 * unit at most): longer snapshots are trimmed to the resync tail rather than refused.
 */
const LOG_SNAPSHOT_SAFE_CHARS = Math.floor((15 * 1024 * 1024) / 6);

type PostAttempt = { ok: true } | { ok: false; error: unknown };

export function serve(
  transport: WireTransport,
  controller: Controller,
  options: ServeOptions = {}
): Unsubscribe {
  const attached = new Map<string, ServerAttachment>();
  const calls = new Map<string, AbortController>();
  const blobProducers = new Map<string, BlobProducer>();
  const blobConsumers = new Map<string, BlobConsumer>();
  const instrumentation = options.instrumentation;
  // Over a byte stream, output is queued and bounded instead of buffered by the stream without
  // limit (#3497): everything in post order, except live-log output, which is queued per topic,
  // may be overtaken and may be dropped. Other transports are posted to directly.
  const clock = options.clock ?? monotonicClock;
  const scheduler: OutboundScheduler | undefined = transport.outbound
    ? createOutboundScheduler(transport.outbound, {
        ...options.outbound,
        onDrop: (event) =>
          (options.logger ?? getCurrentLogger()).warn('Wire outbound backlog dropped', event),
      })
    : undefined;
  /** Attach and snapshot requests of a live-log topic: their result travels in its lane. */
  const resultLanes = new Map<string, string>();

  /** The queue lane of a live-log topic; undefined for every other topic (the ordered lane). */
  function logLane(topic: string): string | undefined {
    if (!scheduler || controller.liveTopicKind?.(topic) !== 'liveLog') return undefined;
    return `log:${topic}`;
  }

  function laneFor(message: WireMessage): string | undefined {
    if (
      message.kind === 'update' ||
      message.kind === 'topic-gap' ||
      message.kind === 'topic-error'
    ) {
      return logLane(message.topic);
    }
    return undefined;
  }

  function tryPost(message: WireMessage, lane: string | undefined = laneFor(message)): PostAttempt {
    try {
      if (scheduler) scheduler.send(message, lane);
      else transport.post(message);
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    }
  }

  function post(message: WireMessage, lane?: string): void {
    tryPost(message, lane);
  }

  function postOrThrow(message: WireMessage): void {
    const attempt = tryPost(message);
    if (!attempt.ok) throw attempt.error;
  }

  /**
   * Posts a live update; a live-log topic's updates may be dropped and resynced. Returns the error
   * when the update is too large for one frame (a log lane resyncs to its trimmed tail instead).
   */
  function postUpdate(
    message: WireMessage & { kind: 'update' },
    lane: string | undefined
  ): WireError | undefined {
    // The lane keeps the gap builder after the frame is encoded, so it captures strings only,
    // never the message: no update object outlives its encoding (see ownership.ts).
    const { topic, attachId } = message;
    const gap = (): WireMessage => ({
      kind: 'topic-gap',
      topic,
      attachId: attached.get(topic)?.attachId ?? attachId,
    });
    try {
      if (!scheduler || lane === undefined) {
        const attempt = tryPost(message);
        if (!attempt.ok) throw attempt.error;
      } else scheduler.sendDroppable(lane, message, gap);
    } catch (error) {
      // As post(): a frame that cannot be written is dropped; the follower resyncs on the gap.
      if (isWireError(error, 'TOO_LARGE')) return error;
    }
    return undefined;
  }

  /**
   * The topic's value is too large to send. A gap would make the client refetch a snapshot that
   * is too large as well, again and again; instead it is told once (a retrying TOO_LARGE error),
   * gets no updates while the value stays too large, and gets a gap once it fits again.
   */
  function stopTooLarge(attachment: ServerAttachment, error: unknown): void {
    attachment.tooLarge = true;
    attachment.nextCheckAt = clock.now() + TOO_LARGE_RECHECK_MIN_INTERVAL_MS;
    const topic = attachment.topic;
    const cause = new WireError('TOO_LARGE', `Wire live value '${topic}' is too large to send`, {
      cause: error,
    });
    const failure = serializeWireError(cause);
    post({
      kind: 'topic-error',
      topic,
      attachId: attachment.attachId,
      error: failure,
      retrying: true,
    });
  }

  /** While too large, a change asks for a check (nothing sent) of whether the value fits now. */
  function recheckTooLarge(attachment: ServerAttachment, source: LiveSource): void {
    attachment.checkAgain = true;
    if (attachment.checking || attachment.recheckTimer || attachment.disposed) return;
    const wait = (attachment.nextCheckAt ?? 0) - clock.now();
    if (wait > 0) {
      attachment.recheckTimer = clock.schedule(
        wait,
        () => {
          attachment.recheckTimer = undefined;
          recheckTooLarge(attachment, source);
        },
        { unref: true }
      );
      return;
    }
    attachment.checking = true;
    attachment.checkAgain = false;
    let cost = 0;
    void (async () => {
      try {
        const value = await source.snapshot();
        if (attachment.disposed || !attachment.tooLarge) return;
        const start = clock.now();
        const fits = fitsOneFrame({ kind: 'result', id: attachment.attachId, ok: true, value });
        cost = clock.now() - start;
        if (fits) {
          attachment.tooLarge = false;
          post({ kind: 'topic-gap', topic: attachment.topic, attachId: attachment.attachId });
        }
      } catch {
        // The source failed: the next change checks again.
      } finally {
        attachment.checking = false;
        const interval = Math.min(
          TOO_LARGE_RECHECK_MAX_INTERVAL_MS,
          Math.max(TOO_LARGE_RECHECK_MIN_INTERVAL_MS, 9 * cost)
        );
        attachment.nextCheckAt = clock.now() + interval;
        // Changes during the check: a trailing check, after the interval.
        if (attachment.checkAgain && attachment.tooLarge) recheckTooLarge(attachment, source);
      }
    })();
  }

  function fitsOneFrame(message: WireMessage): boolean {
    try {
      transport.outbound?.encode(message);
      return true;
    } catch (error) {
      return !isWireError(error, 'TOO_LARGE');
    }
  }

  function postSuccessfulResult(
    id: string,
    value: unknown,
    context: string
  ): ReturnType<typeof serializeWireError> | undefined {
    const lane = resultLanes.get(id);
    const attempt = tryPost({ kind: 'result', id, ok: true, value }, lane);
    if (!attempt.ok && isWireError(attempt.error, 'TOO_LARGE')) {
      return postTooLarge(id, context, attempt.error, lane);
    }
    if (attempt.ok || !isStructuredCloneError(attempt.error)) return undefined;

    const serialized = serializeWireError(
      new WireError(
        'SERIALIZATION',
        `Wire response for ${context} could not be serialized: ${formatStructuredCloneFailure(
          value,
          'value'
        )}`,
        { cause: attempt.error }
      )
    );
    post({ kind: 'result', id, ok: false, ...serialized }, lane);
    return serialized;
  }

  /** The reply could not fit one frame: the caller gets this small error reply instead. */
  function postTooLarge(
    id: string,
    context: string,
    error: WireError,
    lane: string | undefined
  ): ReturnType<typeof serializeWireError> {
    const serialized = serializeWireError(
      new WireError('TOO_LARGE', `Wire response for ${context} is too large to send`, {
        cause: error,
      })
    );
    post({ kind: 'result', id, ok: false, ...serialized }, lane);
    return serialized;
  }

  function replyRequest(
    id: string,
    context: string,
    work: (signal: AbortSignal) => Promise<unknown> | unknown,
    onEnd?: (event: {
      durationMs: number;
      ok: boolean;
      value?: unknown;
      errorCode?: string;
      errorMessage?: string;
    }) => void
  ): void {
    const abort = new AbortController();
    calls.set(id, abort);
    const start = performanceNow();
    let result: Promise<unknown>;
    try {
      result = Promise.resolve(work(abort.signal));
    } catch (error) {
      result = Promise.reject(error);
    }
    result
      .then(
        (value) => {
          let responseValue = value;
          let downloadChannel: string | undefined;
          if (isDownloadFileOpenResult(value)) {
            const channel = createChannelId();
            downloadChannel = channel;
            blobProducers.set(
              channel,
              createBlobProducer({
                channel,
                source: value.data.source,
                // Throws when the frame cannot be sent, so the producer ends the transfer.
                post: postOrThrow,
                onClose: () => blobProducers.delete(channel),
              })
            );
            responseValue = { success: true, data: { meta: value.data.meta, channel } };
          }
          const serializationError = postSuccessfulResult(id, responseValue, context);
          if (serializationError) {
            if (downloadChannel) {
              blobProducers.get(downloadChannel)?.close();
              blobProducers.delete(downloadChannel);
            }
            onEnd?.({
              durationMs: performanceNow() - start,
              ok: false,
              errorCode: serializationError.code,
              errorMessage: serializationError.message,
            });
          } else {
            onEnd?.({
              durationMs: performanceNow() - start,
              ok: true,
              value,
            });
          }
        },
        (error: unknown) => {
          const serialized = abort.signal.aborted
            ? {
                code: 'CANCELLED' as const,
                message: 'Wire call cancelled',
                cause:
                  error === undefined ? undefined : capSerializedError(toSerializedError(error)),
              }
            : serializeWireError(error);
          onEnd?.({
            durationMs: performanceNow() - start,
            ok: false,
            errorCode: serialized.code,
            errorMessage: serialized.message,
          });
          // Every error is capped (serializeWireError), so its reply always fits one frame.
          post({ kind: 'result', id, ok: false, ...serialized }, resultLanes.get(id));
        }
      )
      .finally(() => {
        calls.delete(id);
        resultLanes.delete(id);
      });
  }

  function replyControllerCallWithUpload(
    id: string,
    path: string,
    input: unknown,
    upload?: { channel: string; meta: Record<string, unknown> }
  ): void {
    instrumentation?.callStart?.({ callId: id, path, input, side: 'server' });
    const logger = options.logger ?? getCurrentLogger();
    const uploadConsumer = upload
      ? createBlobConsumer({ channel: upload.channel, post })
      : undefined;
    if (uploadConsumer) blobConsumers.set(uploadConsumer.channel, uploadConsumer);
    replyRequest(
      id,
      `call '${path}'`,
      async (signal) => {
        try {
          return await runWithLogger(logger.child({ wireCallId: id, wirePath: path }), () =>
            controller.call(path, input, {
              signal,
              uploadFile: uploadConsumer
                ? createWireFile(upload?.meta as never, uploadConsumer)
                : undefined,
            })
          );
        } finally {
          if (uploadConsumer && blobConsumers.has(uploadConsumer.channel)) {
            blobConsumers.delete(uploadConsumer.channel);
            uploadConsumer.cancel();
          }
        }
      },
      (event) =>
        instrumentation?.callEnd?.({
          callId: id,
          path,
          side: 'server',
          durationMs: event.durationMs,
          ok: event.ok,
          result: event.value,
          errorCode: event.errorCode,
          errorMessage: event.errorMessage,
        })
    );
  }

  function replySnapshot(id: string, topic: string): void {
    const start = performanceNow();
    const lane = logLane(topic);
    let heldAtSnapshot = 0;
    if (lane) resultLanes.set(id, lane);
    replyRequest(
      id,
      `snapshot '${topic}'`,
      async (signal) => {
        if (signal.aborted) throw new WireError('CANCELLED', 'Wire snapshot cancelled');
        try {
          const lease = requireLiveLease(controller, topic);
          try {
            const source = await lease.ready();
            // The client is fetching the snapshot: from here on its updates are needed again.
            const afterDrop = lane ? (scheduler?.resume(lane) ?? false) : false;
            heldAtSnapshot = attached.get(topic)?.heldChanges ?? 0;
            const full = await source.snapshot();
            const snapshot =
              afterDrop || (lane !== undefined && logTextLength(full) > LOG_SNAPSHOT_SAFE_CHARS)
                ? trimLiveLogSnapshot(
                    full,
                    options.outbound?.resyncLogTailBytes ?? RESYNC_LOG_TAIL_BYTES
                  )
                : full;
            instrumentation?.snapshot?.({
              requestId: id,
              topic,
              durationMs: performanceNow() - start,
              ok: true,
            });
            return snapshot;
          } finally {
            await lease.release();
          }
        } catch (error) {
          instrumentation?.snapshot?.({
            requestId: id,
            topic,
            durationMs: performanceNow() - start,
            ok: false,
            errorCode: error instanceof WireError ? error.code : 'HANDLER_ERROR',
          });
          throw error;
        }
      },
      (event) => {
        // The client's follower gave up on this snapshot: hold its updates until the value fits.
        const attachment = attached.get(topic);
        if (!attachment || attachment.disposed || lane) return;
        if (event.errorCode === 'TOO_LARGE') attachment.tooLarge = true;
        else if (event.ok && attachment.tooLarge) {
          // A snapshot of the value was sent, so it fits: its updates flow again from here.
          attachment.tooLarge = false;
          attachment.recheckTimer?.dispose();
          attachment.recheckTimer = undefined;
          // A change held back after that snapshot was taken: the client resyncs to it.
          if ((attachment.heldChanges ?? 0) !== heldAtSnapshot) {
            post({ kind: 'topic-gap', topic, attachId: attachment.attachId });
          }
        }
      }
    );
  }

  function logTextLength(snapshot: LiveSnapshot<unknown>): number {
    const text = (snapshot.data as { text?: unknown } | undefined)?.text;
    return typeof text === 'string' ? text.length : 0;
  }

  function detachAll(): void {
    for (const attachment of attached.values()) disposeAttachment(attachment);
    attached.clear();
  }

  function disposeAttachment(attachment: ServerAttachment): void {
    if (attachment.disposed) return;
    attachment.disposed = true;
    attachment.recheckTimer?.dispose();
    attachment.unsubscribe?.();
    // Its queued log frames go with it, unless the topic already has a newer attachment.
    const current = attached.get(attachment.topic);
    const lane = logLane(attachment.topic);
    if (lane && (current === undefined || current === attachment)) scheduler?.discard(lane);
    // Release is fire-and-forget; a rejection here must never escape as an
    // unhandled rejection (fatal in the Electron main process).
    void attachment.release().catch((error: unknown) => {
      const logger = options.logger ?? getCurrentLogger();
      logger.warn('Wire attachment release failed', { error: toSerializedError(error) });
    });
  }

  function closeAllBlobChannels(): void {
    for (const producer of blobProducers.values()) producer.close();
    blobProducers.clear();
    for (const consumer of blobConsumers.values()) {
      consumer.fail(new WireError('DISCONNECTED', 'Wire transport disconnected'));
      consumer.cancel();
    }
    blobConsumers.clear();
  }

  function abortAll(): void {
    for (const abort of calls.values()) abort.abort();
    calls.clear();
  }

  function handleMessage(message: WireMessage): void {
    switch (message.kind) {
      case 'call':
        replyControllerCallWithUpload(message.id, message.path, message.input, message.upload);
        break;
      case 'snapshot':
        replySnapshot(message.id, message.topic);
        break;
      case 'attach':
        {
          const lane = logLane(message.topic);
          if (lane) resultLanes.set(message.id, lane);
        }
        replyRequest(message.id, `attach '${message.topic}'`, async (signal) => {
          if (signal.aborted) throw new WireError('CANCELLED', 'Wire attach cancelled');
          const existing = attached.get(message.topic);
          const isLiveAttachment = (attachment: ServerAttachment): boolean =>
            !attachment.disposed &&
            !attachment.signal.aborted &&
            !signal.aborted &&
            attached.get(message.topic) === attachment;
          if (existing) {
            if (existing.attachId === message.id) {
              await existing.ready;
              if (!isLiveAttachment(existing)) {
                throw new WireError('CANCELLED', 'Wire attach superseded');
              }
              return undefined;
            }
            // Each connection owns one live attachment identity. Replacing a
            // pending or established attachment prevents a late frame or
            // detach from the previous identity from affecting the new one.
            calls.get(existing.attachId)?.abort();
            attached.delete(message.topic);
            disposeAttachment(existing);
            instrumentation?.topicDetach?.({
              topic: message.topic,
              attachmentCount: attached.size,
            });
          }
          const lease = requireLiveLease(controller, message.topic);
          const attachment: ServerAttachment = {
            topic: message.topic,
            attachId: message.id,
            signal,
            ready: Promise.resolve(),
            release: lease.release,
            disposed: false,
          };
          attached.set(message.topic, attachment);
          attachment.ready = (async () => {
            try {
              const source = await lease.ready();
              if (
                attachment.disposed ||
                signal.aborted ||
                attached.get(message.topic) !== attachment
              ) {
                return;
              }

              const lane = logLane(message.topic);
              const unsubscribe = await source.subscribe(
                (update) => {
                  // A superseded or detached attachment's late output is not sent.
                  if (attachment.disposed) return;
                  if (attachment.tooLarge) {
                    attachment.heldChanges = (attachment.heldChanges ?? 0) + 1;
                    return recheckTooLarge(attachment, source);
                  }
                  const tooLarge = postUpdate(
                    {
                      kind: 'update',
                      topic: message.topic,
                      attachId: attachment.attachId,
                      update,
                    },
                    lane
                  );
                  if (!tooLarge) return;
                  // An event is not state: losing one is a gap, as under backpressure.
                  if (controller.liveTopicKind?.(message.topic) === 'eventStream') {
                    post({
                      kind: 'topic-gap',
                      topic: message.topic,
                      attachId: attachment.attachId,
                    });
                  } else stopTooLarge(attachment, tooLarge);
                },
                {
                  onGap: () => {
                    if (attachment.disposed) return;
                    // While too large a gap is a change like any other (e.g. an onward replica
                    // reseeded): held, and the throttled check sends the client a gap if it fits.
                    if (attachment.tooLarge) {
                      attachment.heldChanges = (attachment.heldChanges ?? 0) + 1;
                      return recheckTooLarge(attachment, source);
                    }
                    post({
                      kind: 'topic-gap',
                      topic: message.topic,
                      attachId: attachment.attachId,
                    });
                  },
                  signal,
                  onError: (error, context) => {
                    if (attachment.disposed) return;
                    post({
                      kind: 'topic-error',
                      topic: message.topic,
                      attachId: attachment.attachId,
                      error: serializeWireError(error),
                      retrying: context.retrying,
                    });
                    if (!context.retrying && attached.get(message.topic) === attachment) {
                      attached.delete(message.topic);
                      disposeAttachment(attachment);
                    }
                  },
                }
              );
              if (
                attachment.disposed ||
                signal.aborted ||
                attached.get(message.topic) !== attachment
              ) {
                unsubscribe();
                return;
              }
              attachment.unsubscribe = unsubscribe;
              instrumentation?.topicAttach?.({
                topic: message.topic,
                attachmentCount: attached.size,
              });
            } catch (error) {
              if (attached.get(message.topic) === attachment) attached.delete(message.topic);
              disposeAttachment(attachment);
              throw error;
            }
          })();
          await attachment.ready;
          if (!isLiveAttachment(attachment)) {
            if (attached.get(message.topic) === attachment) attached.delete(message.topic);
            disposeAttachment(attachment);
            throw new WireError('CANCELLED', 'Wire attach superseded');
          }
          return undefined;
        });
        break;
      case 'detach':
        {
          const attachment = attached.get(message.topic);
          if (attachment && message.attachId === attachment.attachId) {
            attached.delete(message.topic);
            disposeAttachment(attachment);
            instrumentation?.topicDetach?.({
              topic: message.topic,
              attachmentCount: attached.size,
            });
          }
        }
        break;
      case 'cancel':
        instrumentation?.cancel?.({ callId: message.id, side: 'server' });
        calls.get(message.id)?.abort();
        break;
      case 'blob-pull':
        {
          const producer = blobProducers.get(message.channel);
          if (producer) {
            producer.grant(message.credit);
          } else {
            post({
              kind: 'blob-error',
              channel: message.channel,
              error: { code: 'DISCONNECTED', message: 'Unknown blob channel' },
            });
          }
        }
        break;
      case 'blob-chunk':
        blobConsumers.get(message.channel)?.push(message.seq, message.data);
        break;
      case 'blob-end':
        blobConsumers.get(message.channel)?.end();
        blobConsumers.delete(message.channel);
        break;
      case 'blob-error':
        blobConsumers
          .get(message.channel)
          ?.fail(
            new WireError(message.error.code, message.error.message, { cause: message.error.cause })
          );
        blobConsumers.delete(message.channel);
        break;
      case 'blob-close':
        blobProducers.get(message.channel)?.close();
        blobProducers.delete(message.channel);
        blobConsumers
          .get(message.channel)
          ?.fail(new WireError('CANCELLED', 'Blob channel closed by peer'));
        blobConsumers.delete(message.channel);
        break;
      case 'result':
      case 'update':
      case 'topic-gap':
      case 'topic-error':
        break;
    }
  }

  const unsubscribeMessage = transport.onMessage(handleMessage);
  const unsubscribeDisconnect = transport.onDisconnect(() => {
    // Nothing more can be written: drop the queue first, so cancellations do not queue behind it.
    scheduler?.dispose();
    abortAll();
    detachAll();
    closeAllBlobChannels();
  });

  return () => {
    unsubscribeMessage();
    unsubscribeDisconnect();
    detachAll();
    // A stopped serve() writes nothing more over a byte stream, even if the stream stays open.
    scheduler?.dispose();
    abortAll();
    closeAllBlobChannels();
  };
}

function performanceNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function createChannelId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `blob_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

function requireLiveLease(controller: Controller, topic: string) {
  const lease = controller.acquireLive(topic);
  if (!lease) throw new WireError('UNKNOWN_TOPIC', `Unknown live topic '${topic}'`);
  return lease;
}

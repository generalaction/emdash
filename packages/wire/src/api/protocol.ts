import { toSerializedError, type SerializedError, type Unsubscribe } from '@emdash/shared';
import type { LiveUpdate } from './channel';

export type WireErrorCode =
  | 'CANCELLED'
  | 'DISCONNECTED'
  | 'SERIALIZATION'
  | 'UNKNOWN_PROCEDURE'
  | 'UNKNOWN_TOPIC'
  | 'NOT_FOUND'
  | 'MISSING_HANDLER'
  | 'CONTRACT_MISMATCH'
  | 'ALREADY_EXISTS'
  | 'TIMEOUT'
  /** One message too large for a frame; only that call fails. Old peers pass it on as opaque. */
  | 'TOO_LARGE'
  | 'HANDLER_ERROR';

export type WireCallMessage = {
  kind: 'call';
  id: string;
  path: string;
  input: unknown;
  upload?: {
    channel: string;
    meta: WireFileMeta;
  };
};

export type WireSnapshotMessage = {
  kind: 'snapshot';
  id: string;
  topic: string;
};

export type WireAttachMessage = {
  kind: 'attach';
  id: string;
  topic: string;
};

export type WireDetachMessage = {
  kind: 'detach';
  topic: string;
  /** Clients may omit this for compatibility; servers only detach a matching stamped attachment. */
  attachId?: string;
};

export type WireCancelMessage = {
  kind: 'cancel';
  id: string;
};

export type WireResultMessage =
  | {
      kind: 'result';
      id: string;
      ok: true;
      value: unknown;
    }
  | {
      kind: 'result';
      id: string;
      ok: false;
      code: WireErrorCode;
      message: string;
      cause?: SerializedError;
      delivery?: 'not-sent';
    };

export type WireUpdateMessage = {
  kind: 'update';
  topic: string;
  /** Old peers omit this and retain topic-only matching. */
  attachId?: string;
  update: LiveUpdate;
};

export type WireTopicGapMessage = {
  kind: 'topic-gap';
  topic: string;
  attachId?: string;
};

export type WireTopicErrorMessage = {
  kind: 'topic-error';
  topic: string;
  attachId?: string;
  error: SerializedWireError;
  retrying: boolean;
};

export type WireFileMeta = {
  name: string;
  mimeType: string;
  size?: number;
  lastModified?: number;
  [key: string]: unknown;
};

export type WireBlobPullMessage = {
  kind: 'blob-pull';
  channel: string;
  credit: number;
};

export type WireBlobChunkMessage = {
  kind: 'blob-chunk';
  channel: string;
  seq: number;
  data: Uint8Array;
};

export type WireBlobEndMessage = {
  kind: 'blob-end';
  channel: string;
};

export type WireBlobErrorMessage = {
  kind: 'blob-error';
  channel: string;
  error: SerializedWireError;
};

export type WireBlobCloseMessage = {
  kind: 'blob-close';
  channel: string;
};

export type WireMessage =
  | WireCallMessage
  | WireSnapshotMessage
  | WireAttachMessage
  | WireDetachMessage
  | WireCancelMessage
  | WireResultMessage
  | WireUpdateMessage
  | WireTopicGapMessage
  | WireTopicErrorMessage
  | WireBlobPullMessage
  | WireBlobChunkMessage
  | WireBlobEndMessage
  | WireBlobErrorMessage
  | WireBlobCloseMessage;

/** A transport that may switch physical channels: it never reports byte-level activity. */
export type ChannelSwitchingTransport = Omit<WireTransport, 'onActivity'> & { onActivity?: never };

export type WireTransport = {
  post(message: WireMessage): void;
  onMessage(cb: (message: WireMessage) => void): Unsubscribe;
  onDisconnect(cb: () => void): Unsubscribe;
  /**
   * Fires whenever inbound bytes arrive, before they complete a message. A large frame on a slow
   * link can take many seconds to finish; byte arrival is still proof the peer is alive.
   *
   * A capability of one physical byte stream only (`streamTransport`). Wrappers that can switch
   * between physical channels (`replaceableTransport`, `reconnectingTransport`) deliberately do
   * not expose it (their types declare it `never`): activity above such a wrapper cannot say which
   * channel or generation it came from. Observe each physical channel directly, before wrapping.
   */
  onActivity?(cb: () => void): Unsubscribe;
  /**
   * Fires whenever the transport establishes connectivity, including the first
   * time. Presence of this hook marks the transport as reconnect-capable and
   * opts connections into holding calls issued while disconnected until the
   * next reconnect or their deadline; transports without it fail such calls
   * immediately.
   */
  onReconnect?(cb: () => void): Unsubscribe;
  /**
   * Fires once when the transport gives up permanently (reconnect abandoned or
   * the transport closed), carrying the cause. Connections reject all held and
   * future calls with a `WireError('DISCONNECTED')` wrapping it.
   */
  onTerminalFailure?(cb: (error: unknown) => void): Unsubscribe;
  /**
   * Outbound backpressure, for transports that write to a byte stream (`streamTransport`). With
   * it, `serve()` queues output per topic when the stream is full instead of letting the stream
   * buffer it without limit (see `outbound-scheduler.ts`). Transports without it are posted to
   * directly, as before.
   */
  outbound?: WireOutbound;
  close?(): void;
};

export type WireOutbound = {
  /** Encodes a message into one frame, exactly as `post` would. Throws where `post` would. */
  encode(message: WireMessage): Uint8Array;
  /** Writes an encoded frame. False once the stream wants no more until `onDrain` fires. */
  write(frame: Uint8Array): boolean;
  /** Fires when a stream that returned false from `write` can take more. */
  onDrain(cb: () => void): Unsubscribe;
};

export class WireError extends Error {
  /** Present only when the failing request was never handed to its peer. */
  readonly delivery?: 'not-sent';

  constructor(
    readonly code: WireErrorCode,
    message: string,
    options: { cause?: unknown; delivery?: 'not-sent' } = {}
  ) {
    super(message, options);
    this.name = 'WireError';
    this.delivery = options.delivery;
  }
}

export type SerializedWireError = {
  code: WireErrorCode;
  message: string;
  cause?: SerializedError;
  delivery?: 'not-sent';
};

/**
 * Error text sent on the wire is capped (in UTF-16 units; at most 6 bytes each once escaped), far
 * below the frame limit: an error must never be the message that is too large to send.
 */
const MAX_WIRE_ERROR_TEXT = 8 * 1024;

export function capWireErrorText(text: string): string {
  if (text.length <= MAX_WIRE_ERROR_TEXT) return text;
  return `${text.slice(0, MAX_WIRE_ERROR_TEXT)}… [${text.length - MAX_WIRE_ERROR_TEXT} more characters]`;
}

export function capSerializedError(error: SerializedError): SerializedError {
  return {
    name: capWireErrorText(error.name),
    message: capWireErrorText(error.message),
    ...(error.stack === undefined ? {} : { stack: capWireErrorText(error.stack) }),
  };
}

export function serializeWireError(error: unknown): SerializedWireError {
  if (error instanceof WireError) {
    return {
      code: error.code,
      message: capWireErrorText(error.message),
      cause: serializeCause(error.cause),
      ...(error.delivery ? { delivery: error.delivery } : {}),
    };
  }
  const message = capWireErrorText(error instanceof Error ? error.message : String(error));
  return { code: 'HANDLER_ERROR', message, cause: capSerializedError(toSerializedError(error)) };
}

export function isWireError(error: unknown, code?: WireErrorCode): error is WireError {
  return error instanceof WireError && (code === undefined || error.code === code);
}

export function isWireMessage(value: unknown): value is WireMessage {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Record<string, unknown>;
  switch (message.kind) {
    case 'call':
      return typeof message.id === 'string' && typeof message.path === 'string';
    case 'snapshot':
    case 'attach':
      return typeof message.id === 'string' && typeof message.topic === 'string';
    case 'detach':
      return (
        typeof message.topic === 'string' &&
        (message.attachId === undefined || typeof message.attachId === 'string')
      );
    case 'cancel':
      return typeof message.id === 'string';
    case 'result':
      if (typeof message.id !== 'string') return false;
      if (message.ok === true) return true;
      return (
        message.ok === false &&
        typeof message.code === 'string' &&
        typeof message.message === 'string'
      );
    case 'update':
      return (
        typeof message.topic === 'string' &&
        typeof message.update === 'object' &&
        (message.attachId === undefined || typeof message.attachId === 'string')
      );
    case 'topic-gap':
      return (
        typeof message.topic === 'string' &&
        (message.attachId === undefined || typeof message.attachId === 'string')
      );
    case 'topic-error':
      return (
        typeof message.topic === 'string' &&
        typeof message.error === 'object' &&
        typeof message.retrying === 'boolean' &&
        (message.attachId === undefined || typeof message.attachId === 'string')
      );
    case 'blob-pull':
      return typeof message.channel === 'string' && typeof message.credit === 'number';
    case 'blob-chunk':
      return (
        typeof message.channel === 'string' &&
        typeof message.seq === 'number' &&
        message.data instanceof Uint8Array
      );
    case 'blob-end':
    case 'blob-close':
      return typeof message.channel === 'string';
    case 'blob-error':
      return typeof message.channel === 'string' && typeof message.error === 'object';
    default:
      return false;
  }
}

function serializeCause(cause: unknown): SerializedError | undefined {
  if (cause === undefined) return undefined;
  return capSerializedError(isSerializedError(cause) ? cause : toSerializedError(cause));
}

function isSerializedError(value: unknown): value is SerializedError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { name?: unknown }).name === 'string' &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

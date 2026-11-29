import type { Result, Unsubscribe } from '@emdash/shared';
import { z } from 'zod';

/**
 * Generic subscription-channel vocabulary shared by every live endpoint kind.
 * These shapes are what actually travels over the wire for topics
 * (snapshot/update/cursor) and mutations (envelope/result); the concrete live
 * primitives interpret the opaque deltas. The RPC core depends only on this
 * module, never on the live layer.
 */

export const liveCursorSchema = z.object({
  generation: z.number().int().nonnegative(),
  sequence: z.number().int().nonnegative(),
});

export type LiveCursor = z.infer<typeof liveCursorSchema>;

export const liveCursorEntrySchema = z.object({
  model: z.string(),
  key: z.unknown(),
  cursor: liveCursorSchema,
});

export type LiveCursorEntry = z.infer<typeof liveCursorEntrySchema>;

export function liveSnapshotSchema<T extends z.ZodTypeAny>(data: T) {
  return z.object({
    generation: z.number().int().nonnegative(),
    sequence: z.number().int().nonnegative(),
    data: data,
  });
}

export type LiveSnapshot<T> = {
  generation: number;
  sequence: number;
  timestamp: number;
  data: T;
};

export const liveUpdateSchema = z.object({
  generation: z.number().int().nonnegative(),
  baseSequence: z.number().int().nonnegative(),
  sequence: z.number().int().nonnegative(),
  timestamp: z.number().int().nonnegative(),
  /** Transport-opaque delta interpreted by the concrete live primitive. */
  delta: z.unknown(),
  /** IDs of client mutations whose effects this update contains. */
  mutationIds: z.array(z.string()).optional(),
});

export type LiveUpdate = z.infer<typeof liveUpdateSchema>;

export type LiveAttachmentErrorContext = {
  retrying: boolean;
};

export type LiveSubscribeOptions = {
  onGap?: () => void;
  onError?: (error: unknown, context: LiveAttachmentErrorContext) => void;
  signal?: AbortSignal;
};

export interface LiveSource {
  snapshot(): LiveSnapshot<unknown> | Promise<LiveSnapshot<unknown>>;
  subscribe(
    cb: (update: LiveUpdate) => void,
    options?: LiveSubscribeOptions
  ): Unsubscribe | Promise<Unsubscribe>;
}

export const liveLogSnapshotDataSchema = z.object({
  baseOffset: z.number().int().nonnegative(),
  text: z.string(),
  truncated: z.boolean(),
});

export type LiveLogSnapshotData = z.infer<typeof liveLogSnapshotDataSchema>;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Keeps only the last `maxBytes` of a live log snapshot, starting at a line boundary where there
 * is one, and marks it truncated. `baseOffset` moves with the cut, so a follower that already has
 * the bytes up to an offset inside the kept tail appends only what it is missing, and any other
 * follower resets to the tail. Used for the resync after `serve()` dropped a log's queued output,
 * where the dropped part is lost anyway and a full retained tail would cost the link again.
 */
export function trimLiveLogSnapshot<T>(
  snapshot: LiveSnapshot<T>,
  maxBytes: number
): LiveSnapshot<T> {
  const parsed = liveLogSnapshotDataSchema.safeParse(snapshot.data);
  if (!parsed.success) return snapshot;
  const limit = maxBytes > 0 ? Math.floor(maxBytes) : 0;
  const bytes = textEncoder.encode(parsed.data.text);
  if (bytes.byteLength <= limit) return snapshot;
  let cut = bytes.byteLength - limit;
  const newline = bytes.indexOf(0x0a, cut);
  if (newline >= 0 && newline < bytes.byteLength - 1) cut = newline + 1;
  while (cut < bytes.byteLength && (bytes[cut]! & 0xc0) === 0x80) cut += 1;
  return {
    ...snapshot,
    data: {
      ...parsed.data,
      baseOffset: parsed.data.baseOffset + cut,
      text: textDecoder.decode(bytes.subarray(cut)),
      truncated: true,
    } as T,
  };
}

export const eventStreamSnapshotDataSchema = z.object({});

export type EventStreamSnapshotData = z.infer<typeof eventStreamSnapshotDataSchema>;

/** A draft-mutating function applied by live-state producers and contract mutation handlers. */
export type Mutator<T> = (draft: T) => void;

export type LiveMutationInput<I> = I & {
  mutationId?: string;
};

export type LiveMutationSuccess<D> = {
  data: D;
  cursors: LiveCursorEntry[];
};

export type LiveMutationResult<D, E> = Result<LiveMutationSuccess<D>, E>;

export function createMutationId(): string {
  return `mutation_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

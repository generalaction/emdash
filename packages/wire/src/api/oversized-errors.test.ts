import { EventEmitter } from 'node:events';
import { err, ok } from '@emdash/shared';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { client } from '../rpc/client';
import { createController } from '../rpc/controller';
import type { LiveSource } from './channel';
import type { Controller } from './controller';
import { defineContract, downloadFile, uploadFile } from './define';
import {
  bytesSource,
  link,
  liveController,
  MAX_ERROR_FRAME_BYTES,
  MAX_FRAME_BYTES,
  MiB,
  settle,
} from './oversized-test-link';
import { WireError } from './protocol';
import { streamTransport } from './transports/stream';

const blobContract = defineContract({
  download: downloadFile({ input: z.object({ id: z.string() }), error: z.object({}) }),
  upload: uploadFile({
    input: z.object({ id: z.string() }),
    result: z.object({ bytes: z.number() }),
    error: z.object({ message: z.string() }),
  }),
});

describe('errors are capped well below the frame limit', () => {
  it('fails an upload whose source throws a huge error without wedging the connection', async () => {
    const uploadErrors: string[] = [];
    const controller = createController(blobContract, {
      download: () => err({}),
      upload: async (_input, file) => {
        try {
          return ok({ bytes: (await file.bytes()).byteLength });
        } catch (error) {
          uploadErrors.push((error as Error).message);
          return err({ message: 'upload failed' });
        }
      },
    });
    const h = link(controller as Controller);
    const api = client(blobContract, h.connection);
    async function* failing(): AsyncIterable<Uint8Array> {
      yield new Uint8Array([1, 2, 3]);
      throw new Error('E'.repeat(17 * MiB));
    }
    const result = await api.upload(
      { id: 'u' },
      { name: 'f', mimeType: 'application/octet-stream', source: failing() }
    );
    expect(result).toEqual(err({ message: 'upload failed' }));
    expect(uploadErrors).toHaveLength(1);
    expect(uploadErrors[0]!.length).toBeLessThan(MAX_ERROR_FRAME_BYTES);
    // The host connection is still usable: no latched "disconnected" state.
    await expect(api.download({ id: 'next' })).resolves.toEqual(err({}));
    expect(Math.max(...h.toServer.frames, ...h.toClient.frames)).toBeLessThan(MAX_FRAME_BYTES);
    expect(h.disconnects).toEqual([]);
    h.close();
  });

  it('fails a download whose source throws a huge error instead of hanging', async () => {
    async function* failing(): AsyncIterable<Uint8Array> {
      yield new Uint8Array([1]);
      throw new Error('E'.repeat(17 * MiB));
    }
    const controller = createController(blobContract, {
      download: () =>
        ok({ meta: { name: 'f', mimeType: 'application/octet-stream' }, source: failing() }),
      upload: async () => ok({ bytes: 0 }),
    });
    const h = link(controller as Controller);
    const api = client(blobContract, h.connection);
    const result = await api.download({ id: 'd' });
    if (!result.success) throw new Error('expected a download handle');
    const error = await result.data.bytes().then(
      () => undefined,
      (failure: Error) => failure
    );
    expect(error?.message.length).toBeLessThan(MAX_ERROR_FRAME_BYTES);
    expect(h.disconnects).toEqual([]);
    h.close();
  });

  it('delivers a topic error whose message is huge, capped', async () => {
    const errors: WireError[] = [];
    let fail: ((error: unknown) => void) | undefined;
    const source: LiveSource = {
      snapshot: () => ({ generation: 1, sequence: 0, timestamp: 0, data: {} }),
      subscribe: (_cb, options) => {
        fail = (error) => options?.onError?.(error, { retrying: false });
        return () => {};
      },
    };
    const h = link(liveController(new Map([['broken', { source, kind: 'liveModel' }]])));
    await h.connection.attach('broken', () => {}, {
      onReattachError: (error) => errors.push(error),
    });
    fail?.(new Error('E'.repeat(17 * MiB)));
    await settle();
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message.length).toBeLessThan(MAX_ERROR_FRAME_BYTES);
    expect(h.disconnects).toEqual([]);
    h.close();
  });

  it('answers a failing call whose path is near the limit instead of leaving it pending', async () => {
    const h = link(
      liveController(new Map(), async (path) => {
        throw new Error(`failed: ${path}`);
      })
    );
    // The request is just under the limit; any error naming the path would be over it.
    const path = 'p'.repeat(MAX_FRAME_BYTES - 200);
    await expect(h.connection.call(path, {})).rejects.toBeInstanceOf(WireError);
    await expect(h.connection.call('ping', {})).rejects.toMatchObject({ code: 'HANDLER_ERROR' });
    expect(Math.max(...h.toClient.frames)).toBeLessThan(MAX_ERROR_FRAME_BYTES);
    expect(h.disconnects).toEqual([]);
    h.close();
  });
});

describe('a blob frame that cannot be sent', () => {
  it('fails only that upload: the server sees an error and the connection stays usable', async () => {
    const uploadErrors: string[] = [];
    const controller = createController(blobContract, {
      download: () => err({}),
      upload: async (_input, file) => {
        try {
          return ok({ bytes: (await file.bytes()).byteLength });
        } catch (error) {
          uploadErrors.push((error as WireError).code);
          return err({ message: 'upload failed' });
        }
      },
    });
    const h = link(controller as Controller, 'client');
    const api = client(blobContract, h.connection);
    const result = await api.upload(
      { id: 'u' },
      {
        name: 'f',
        mimeType: 'application/octet-stream',
        source: bytesSource(new Uint8Array([1, 2, 3])),
      }
    );
    expect(result).toEqual(err({ message: 'upload failed' }));
    expect(uploadErrors).toEqual(['TOO_LARGE']);
    await expect(api.download({ id: 'next' })).resolves.toEqual(err({}));
    expect(h.transport.connected).toBe(true);
    expect(h.disconnects).toEqual([]);
    h.close();
  });

  it('fails only that download: the client sees an error instead of hanging', async () => {
    const controller = createController(blobContract, {
      download: () =>
        ok({
          meta: { name: 'f', mimeType: 'application/octet-stream' },
          source: bytesSource(new Uint8Array(9)),
        }),
      upload: async () => ok({ bytes: 0 }),
    });
    const h = link(controller as Controller, 'server');
    const api = client(blobContract, h.connection);
    const result = await api.download({ id: 'd' });
    if (!result.success) throw new Error('expected a download handle');
    await expect(result.data.bytes()).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(api.download({ id: 'again' })).resolves.toMatchObject({ success: true });
    expect(h.disconnects).toEqual([]);
    h.close();
  });
});

describe('frame size edge cases', () => {
  it('measures UTF-8 bytes, not UTF-16 code units', () => {
    const written: Uint8Array[] = [];
    const sender = streamTransport(new EventEmitter() as never, {
      write: (chunk: string | Uint8Array) => void written.push(chunk as Uint8Array),
    });
    const overhead = JSON.stringify({ kind: 'cancel', id: '' }).length;
    // '€' is one UTF-16 unit and three UTF-8 bytes: this id is under the limit in code units only.
    const id = '€'.repeat(Math.floor((MAX_FRAME_BYTES - overhead) / 3) + 1);
    expect(JSON.stringify({ kind: 'cancel', id }).length).toBeLessThan(MAX_FRAME_BYTES);
    expect(() => sender.post({ kind: 'cancel', id })).toThrow(
      expect.objectContaining({ code: 'TOO_LARGE' })
    );
    expect(written).toHaveLength(0);
    // Exactly at the limit in UTF-8 bytes (3-byte chars plus one ASCII filler) still goes.
    const room = MAX_FRAME_BYTES - overhead;
    const atLimit = '€'.repeat(Math.floor(room / 3)) + 'a'.repeat(room % 3);
    sender.post({ kind: 'cancel', id: atLimit });
    expect(written[0]!.byteLength).toBe(5 + MAX_FRAME_BYTES);
  });

  it('fails a call whose input cannot be stringified at all, without detaching the link', async () => {
    const h = link(liveController(new Map()));
    // What JSON.stringify does past V8's string limit (about 512 MiB), without allocating it.
    const input = {
      toJSON() {
        throw new RangeError('Invalid string length');
      },
    };
    await expect(h.connection.call('echo', input)).rejects.toMatchObject({
      code: 'TOO_LARGE',
      delivery: 'not-sent',
    });
    expect(h.transport.connected).toBe(true);
    await expect(h.connection.call('ping', {})).resolves.toBe('pong');
    expect(h.disconnects).toEqual([]);
    h.close();
  });

  it('caps the cause of a cancelled call whose handler rejects with a huge error', async () => {
    const h = link(
      liveController(new Map(), (_path, _input, meta) => {
        return new Promise((_resolve, reject) => {
          meta?.signal?.addEventListener('abort', () => reject(new Error('E'.repeat(17 * MiB))), {
            once: true,
          });
        });
      })
    );
    const abort = new AbortController();
    const call = h.connection.call('slow', {}, { signal: abort.signal });
    await settle();
    const framesBefore = h.toClient.frames.length;
    abort.abort();
    await expect(call).rejects.toMatchObject({ code: 'CANCELLED' });
    await settle();
    // The server still answers the cancelled call, with a small frame.
    const replies = h.toClient.frames.slice(framesBefore);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toBeLessThan(MAX_ERROR_FRAME_BYTES);
    expect(h.disconnects).toEqual([]);
    h.close();
  });
});

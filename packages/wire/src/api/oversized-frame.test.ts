import { EventEmitter } from 'node:events';
import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { LiveStateSource } from '../live/state/source';
import type { LiveUpdate } from './channel';
import { connect } from './connect';
import type { Controller } from './controller';
import { WireError, type WireMessage } from './protocol';
import { serve } from './serve';
import { replaceableTransport } from './transports/replaceable';
import { streamTransport } from './transports/stream';

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MiB = 1024 * 1024;

/** A byte pipe like a socket: writes reach the other side's input on a later microtask. */
function pipe() {
  const input = new EventEmitter();
  let written = 0;
  const output = {
    write(chunk: string | Uint8Array) {
      written += typeof chunk === 'string' ? chunk.length : chunk.byteLength;
      queueMicrotask(() => input.emit('data', chunk));
      return true;
    },
    // A socket has events: the server side then queues through its outbound scheduler.
    on() {},
  };
  return {
    input,
    output,
    get written() {
      return written;
    },
  };
}

/**
 * The desktop <-> workspace-server shape: `serve()` over a stream transport on one side, and
 * `connect(replaceableTransport(streamTransport), { maxHeldCalls: 0 })` on the other.
 */
function link(clock = createManualClock()) {
  const state = new LiveStateSource<{ text: string }>({ text: '' }, 1);
  const controller: Controller = {
    call: async (path, input) => {
      const { size } = (input ?? {}) as { size?: number };
      if (path === 'reply') return 'x'.repeat(size ?? 0);
      if (path === 'quotes') return '"'.repeat(size ?? 0);
      if (path === 'fail') throw new Error('e'.repeat(size ?? 0));
      if (path === 'echo') return typeof input === 'string' ? input.length : input;
      return undefined;
    },
    resolveLive: (topic) => (topic === 'state' ? state : null),
    acquireLive: (topic) =>
      topic === 'state' ? { ready: async () => state, release: async () => {} } : null,
    liveTopicKind: () => 'liveModel',
  };
  const toClient = pipe();
  const toServer = pipe();
  const serverTransport = streamTransport(toServer.input as never, toClient.output);
  const clientTransport = streamTransport(toClient.input as never, toServer.output);
  const disconnects: string[] = [];
  serverTransport.onDisconnect(() => disconnects.push('server'));
  clientTransport.onDisconnect(() => disconnects.push('client'));
  const stop = serve(serverTransport, controller, { clock });
  const transport = replaceableTransport();
  transport.onDisconnect(() => disconnects.push('replaceable'));
  transport.install(clientTransport);
  const connection = connect(transport, { maxHeldCalls: 0, callTimeoutMs: 0 });
  return {
    clock,
    connection,
    state,
    disconnects,
    toServer,
    close() {
      connection.dispose();
      stop();
    },
  };
}

async function failure(promise: Promise<unknown>): Promise<WireError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(WireError);
    return error as WireError;
  }
  throw new Error('expected the call to fail');
}

describe('oversized messages fail one call, never the link', () => {
  it('fails an oversized reply with TOO_LARGE while other calls on the link complete', async () => {
    const h = link();
    const before = h.connection.call('echo', { n: 1 });
    // 9 MiB of quotes is under the limit raw, but JSON escaping makes it an 18 MiB frame.
    const big = failure(h.connection.call('quotes', { size: 9 * MiB }));
    const plainBig = failure(h.connection.call('reply', { size: MAX_FRAME_BYTES }));
    const after = h.connection.call('echo', { n: 2 });

    const error = await big;
    expect(error.code).toBe('TOO_LARGE');
    expect(error.message).toBe("Wire response for call 'quotes' is too large to send");
    expect((await plainBig).code).toBe('TOO_LARGE');
    await expect(before).resolves.toEqual({ n: 1 });
    await expect(after).resolves.toEqual({ n: 2 });
    // Under the limit still goes through, on the same link.
    await expect(h.connection.call('reply', { size: 8 * MiB })).resolves.toHaveLength(8 * MiB);
    expect(h.disconnects).toEqual([]);
    h.close();
  });

  it('caps an oversized error reply instead of leaving the caller waiting', async () => {
    const h = link();
    const error = await failure(h.connection.call('fail', { size: 17 * MiB }));
    expect(error.code).toBe('HANDLER_ERROR');
    expect(error.message.length).toBeLessThan(10 * 1024);
    await expect(h.connection.call('echo', 'ok')).resolves.toBe(2);
    expect(h.disconnects).toEqual([]);
    h.close();
  });

  it('rejects an oversized request before sending it while other calls complete', async () => {
    const h = link();
    const before = h.connection.call('echo', 'a');
    const writtenBefore = h.toServer.written;
    const error = await failure(h.connection.call('echo', 'y'.repeat(17 * MiB)));
    expect(error.code).toBe('TOO_LARGE');
    expect(error.delivery).toBe('not-sent');
    expect(error.message).toMatch(/^Wire call 'echo' is too large to send: /);
    // Nothing of the oversized request reached the stream.
    expect(h.toServer.written).toBe(writtenBefore);
    await expect(before).resolves.toBe(1);
    await expect(h.connection.call('echo', 'abc')).resolves.toBe(3);
    expect(h.disconnects).toEqual([]);
    h.close();
  });

  it('reports an oversized live value once and gaps when it fits again', async () => {
    const h = link();
    const updates: LiveUpdate[] = [];
    const errors: string[] = [];
    let gaps = 0;
    await h.connection.attach('state', (update) => updates.push(update), {
      onReattach: () => {
        gaps += 1;
      },
      onReattachError: (error, context) => errors.push(`${error.code}:${context.retrying}`),
    });
    h.state.replace({ text: 'x'.repeat(MAX_FRAME_BYTES) });
    h.state.replace({ text: 'y'.repeat(MAX_FRAME_BYTES) });
    await expect(h.connection.call('echo', 'ok')).resolves.toBe(2);
    expect({ errors, gaps, updates: updates.length }).toEqual({
      errors: ['TOO_LARGE:true'],
      gaps: 0,
      updates: 0,
    });
    h.state.replace({ text: 'small' });
    // The recheck of a too-large value is throttled; its trailing check finds the value fits.
    await h.clock.advanceBy(1_000);
    await expect(h.connection.call('echo', 'ok')).resolves.toBe(2);
    expect(gaps).toBe(1);
    h.state.replace({ text: 'next' });
    await expect(h.connection.call('echo', 'ok')).resolves.toBe(2);
    expect(updates).toHaveLength(1);
    expect(h.disconnects).toEqual([]);
    h.close();
  });
});

class FakeReadable extends EventEmitter {
  push(chunk: string | Uint8Array): void {
    this.emit('data', chunk);
  }
}

/** A sender and a receiver over one captured byte stream. */
function frames() {
  const chunks: Uint8Array[] = [];
  const sender = streamTransport(new FakeReadable(), {
    write(chunk: string | Uint8Array) {
      chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
    },
  });
  const receiverIn = new FakeReadable();
  const receiver = streamTransport(receiverIn, { write() {} });
  const received: WireMessage[] = [];
  let disconnected = false;
  receiver.onMessage((message) => received.push(message));
  receiver.onDisconnect(() => {
    disconnected = true;
  });
  return {
    sender,
    chunks,
    deliver() {
      for (const chunk of chunks.splice(0)) receiverIn.push(chunk);
      return { delivered: received.length, disconnected };
    },
  };
}

describe('streamTransport frame size at the limit', () => {
  const overhead = JSON.stringify({ kind: 'cancel', id: '' }).length;

  it('sends and accepts a JSON frame of exactly the limit', () => {
    const f = frames();
    f.sender.post({ kind: 'cancel', id: 'x'.repeat(MAX_FRAME_BYTES - overhead) });
    expect(f.deliver()).toEqual({ delivered: 1, disconnected: false });
  });

  it('refuses to send a JSON frame one byte over the limit and writes nothing', () => {
    const f = frames();
    const message: WireMessage = { kind: 'cancel', id: 'x'.repeat(MAX_FRAME_BYTES - overhead + 1) };
    expect(() => f.sender.post(message)).toThrow(
      `Wire message is ${MAX_FRAME_BYTES + 1} bytes encoded, over the ${MAX_FRAME_BYTES}-byte frame limit`
    );
    expect(f.chunks).toHaveLength(0);
    f.sender.post({ kind: 'cancel', id: 'next' });
    expect(f.deliver()).toEqual({ delivered: 1, disconnected: false });
  });

  it('measures the encoded size, not the raw string', () => {
    const f = frames();
    // Each ESC escapes to six bytes (\u001b): 3 MiB raw is an 18 MiB frame.
    expect(() => f.sender.post({ kind: 'cancel', id: '\u001b'.repeat(3 * MiB) })).toThrow(
      WireError
    );
    expect(f.chunks).toHaveLength(0);
  });

  it('applies the limit to a binary body: exactly the limit passes, one byte over throws', () => {
    const f = frames();
    f.sender.post({
      kind: 'blob-chunk',
      channel: 'c',
      seq: 0,
      data: new Uint8Array(MAX_FRAME_BYTES),
    });
    expect(() =>
      f.sender.post({
        kind: 'blob-chunk',
        channel: 'c',
        seq: 1,
        data: new Uint8Array(MAX_FRAME_BYTES + 1),
      })
    ).toThrow(WireError);
    expect(f.deliver()).toEqual({ delivered: 1, disconnected: false });
  });

  it('keeps refusing an oversized frame from a misbehaving peer', () => {
    const receiverIn = new FakeReadable();
    const receiver = streamTransport(receiverIn, { write() {} });
    let disconnected = false;
    receiver.onDisconnect(() => {
      disconnected = true;
    });
    const header = new Uint8Array(5);
    header[0] = 0x00;
    new DataView(header.buffer).setUint32(1, MAX_FRAME_BYTES + 1);
    receiverIn.push(header);
    expect(disconnected).toBe(true);
  });
});

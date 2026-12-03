import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { WireMessage } from '../protocol';
import { streamTransport } from './stream';

class FakeReadable extends EventEmitter {
  push(chunk: string | Uint8Array): void {
    this.emit('data', chunk);
  }

  close(): void {
    this.emit('close');
  }
}

class FakeWritable {
  readonly chunks: Array<string | Uint8Array> = [];

  write(chunk: string | Uint8Array): void {
    this.chunks.push(chunk);
  }
}

describe('streamTransport invariant S1: every frame the encoder emits, the decoder accepts', () => {
  it('a > 16 MiB JSON message is refused by the sender and does not tear down the receiver', () => {
    const senderOut = new FakeWritable();
    const sender = streamTransport(new FakeReadable(), senderOut);
    const receiverIn = new FakeReadable();
    const receiver = streamTransport(receiverIn, new FakeWritable());
    const received: WireMessage[] = [];
    let disconnected = false;
    receiver.onMessage((message) => received.push(message));
    receiver.onDisconnect(() => {
      disconnected = true;
    });

    const big = 'x'.repeat(17 * 1024 * 1024);
    // The sender fails this one message with a typed error and emits nothing.
    expect(() => sender.post({ kind: 'result', id: '1', ok: true, value: big })).toThrow(
      expect.objectContaining({ name: 'WireError', code: 'TOO_LARGE' })
    );
    sender.post({ kind: 'result', id: '2', ok: true, value: 'small' });
    for (const chunk of senderOut.chunks) receiverIn.push(chunk);
    expect({ delivered: received.length, disconnected }).toEqual({
      delivered: 1,
      disconnected: false,
    });
  });
});

describe('streamTransport', () => {
  it('parses length-prefixed messages split across chunks and coalesced in one chunk', () => {
    const senderInput = new FakeReadable();
    const senderOutput = new FakeWritable();
    const sender = streamTransport(senderInput, senderOutput);
    sender.post({ kind: 'cancel', id: 'call-1' });
    sender.post({ kind: 'detach', topic: 'topic' });

    const input = new FakeReadable();
    const output = new FakeWritable();
    const receiver = streamTransport(input, output);
    const messages: WireMessage[] = [];
    receiver.onMessage((message) => messages.push(message));
    const combined = concatChunks(senderOutput.chunks);
    input.push(combined.subarray(0, 3));
    input.push(combined.subarray(3, 11));
    input.push(combined.subarray(11));

    expect(messages).toEqual([
      { kind: 'cancel', id: 'call-1' },
      { kind: 'detach', topic: 'topic' },
    ]);
  });

  it('writes binary frames and emits disconnects', () => {
    const input = new FakeReadable();
    const output = new FakeWritable();
    const transport = streamTransport(input, output);
    let disconnected = false;
    transport.onDisconnect(() => {
      disconnected = true;
    });

    transport.post({ kind: 'detach', topic: 'topic' });
    input.close();

    expect(output.chunks).toHaveLength(1);
    expect(output.chunks[0]).toBeInstanceOf(Uint8Array);
    expect(disconnected).toBe(true);
  });

  it('round-trips blob chunks with raw bytes', () => {
    const senderInput = new FakeReadable();
    const senderOutput = new FakeWritable();
    const sender = streamTransport(senderInput, senderOutput);
    const payload = new Uint8Array([0, 10, 255, 42]);

    sender.post({ kind: 'blob-chunk', channel: 'blob', seq: 7, data: payload });

    const input = new FakeReadable();
    const output = new FakeWritable();
    const receiver = streamTransport(input, output);
    const messages: WireMessage[] = [];
    receiver.onMessage((message) => messages.push(message));
    const frame = concatChunks(senderOutput.chunks);
    expect(frame.includes(255)).toBe(true);

    input.push(frame);

    expect(messages).toEqual([{ kind: 'blob-chunk', channel: 'blob', seq: 7, data: payload }]);
  });

  it('reports inbound activity before a split frame completes', () => {
    const senderInput = new FakeReadable();
    const senderOutput = new FakeWritable();
    streamTransport(senderInput, senderOutput).post({ kind: 'cancel', id: 'call-1' });
    const frame = concatChunks(senderOutput.chunks);

    const input = new FakeReadable();
    const receiver = streamTransport(input, new FakeWritable());
    const messages: WireMessage[] = [];
    let activity = 0;
    receiver.onMessage((message) => messages.push(message));
    const stop = receiver.onActivity?.(() => activity++);

    input.push(frame.subarray(0, 4));
    input.push(frame.subarray(4, frame.byteLength - 1));
    expect(activity).toBe(2);
    expect(messages).toEqual([]);

    input.push(frame.subarray(frame.byteLength - 1));
    expect(activity).toBe(3);
    expect(messages).toEqual([{ kind: 'cancel', id: 'call-1' }]);

    stop?.();
    input.push(frame);
    expect(activity).toBe(3);
  });

  it('disconnects on corrupt frames', () => {
    const input = new FakeReadable();
    const output = new FakeWritable();
    const transport = streamTransport(input, output);
    let disconnected = false;
    transport.onDisconnect(() => {
      disconnected = true;
    });

    input.push(new Uint8Array([0xff, 0, 0, 0, 0]));

    expect(disconnected).toBe(true);
  });
});

function concatChunks(chunks: Array<string | Uint8Array>): Uint8Array {
  const encoded = chunks.map((chunk) =>
    typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk
  );
  const total = encoded.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of encoded) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

describe('streamTransport outbound backpressure', () => {
  it('is absent when the output cannot report drain, so serve() posts directly', () => {
    const transport = streamTransport(new FakeReadable(), new FakeWritable());
    expect(transport.outbound).toBeUndefined();
  });

  it('reports a full stream from write() and forwards drain', () => {
    const output = new EventEmitter() as EventEmitter & {
      full: boolean;
      chunks: Uint8Array[];
      write(chunk: Uint8Array): boolean;
    };
    output.full = false;
    output.chunks = [];
    output.write = (chunk) => {
      output.chunks.push(chunk);
      return !output.full;
    };
    const transport = streamTransport(new FakeReadable(), output);
    const outbound = transport.outbound!;
    const message: WireMessage = { kind: 'cancel', id: 'call-1' };
    const frame = outbound.encode(message);

    // The frame is the one post() writes.
    transport.post(message);
    expect(output.chunks[0]).toEqual(frame);

    expect(outbound.write(frame)).toBe(true);
    output.full = true;
    expect(outbound.write(frame)).toBe(false);

    let drained = 0;
    const unsubscribe = outbound.onDrain(() => {
      drained += 1;
    });
    output.emit('drain');
    expect(drained).toBe(1);
    unsubscribe();
    output.emit('drain');
    expect(drained).toBe(1);
  });

  it('refuses writes after disconnect', () => {
    const input = new FakeReadable();
    const output = Object.assign(new EventEmitter(), { write: () => true });
    const transport = streamTransport(input, output);
    input.close();
    expect(() => transport.outbound!.write(new Uint8Array([0]))).toThrow();
  });

  it('ends the transport when the output errors or closes while the input stays open', () => {
    for (const event of ['error', 'close'] as const) {
      const output = Object.assign(new EventEmitter(), { write: () => true });
      const transport = streamTransport(new FakeReadable(), output);
      let disconnected = 0;
      transport.onDisconnect(() => {
        disconnected += 1;
      });
      output.emit(event);
      expect(disconnected).toBe(1);
      expect(() => transport.outbound!.write(new Uint8Array([0]))).toThrow();
    }
  });

  it('ends the transport when writing to the output throws', () => {
    const output = Object.assign(new EventEmitter(), {
      write: (): boolean => {
        throw new Error('EPIPE');
      },
    });
    const transport = streamTransport(new FakeReadable(), output);
    let disconnected = 0;
    transport.onDisconnect(() => {
      disconnected += 1;
    });
    expect(() => transport.outbound!.write(new Uint8Array([0]))).toThrow('EPIPE');
    expect(disconnected).toBe(1);
  });
});

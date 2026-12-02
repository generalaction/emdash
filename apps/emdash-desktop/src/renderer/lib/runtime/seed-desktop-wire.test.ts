import type { WireMessage, WireTransport } from '@emdash/wire/rpc';
import { describe, expect, it, vi } from 'vitest';
import { observeFirstFrame } from './seed-desktop-wire';

function fakeTransport() {
  const listeners = new Set<(message: WireMessage) => void>();
  const transport: WireTransport = {
    post: vi.fn(),
    onMessage: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    onDisconnect: () => () => {},
  };
  const deliver = (message: WireMessage) => listeners.forEach((cb) => cb(message));
  return { transport, deliver };
}

describe('observeFirstFrame', () => {
  it('fires only when the peer sends a frame, not when the client posts or gives up', () => {
    const { transport, deliver } = fakeTransport();
    const onFirstFrame = vi.fn();
    const observed = observeFirstFrame(transport, onFirstFrame);
    const received: WireMessage[] = [];
    observed.onMessage((message) => received.push(message));

    // A call and its client-side cancel (what a wire timeout sends) go out; nothing comes back.
    observed.post({ kind: 'call', id: '1', path: 'account.getSession', input: undefined });
    observed.post({ kind: 'cancel', id: '1' });
    expect(onFirstFrame).not.toHaveBeenCalled();

    const result: WireMessage = { kind: 'result', id: '2', ok: true, value: null };
    deliver(result);
    expect(onFirstFrame).toHaveBeenCalledTimes(1);

    const update: WireMessage = { kind: 'result', id: '3', ok: true, value: 1 };
    deliver(update);
    expect(onFirstFrame).toHaveBeenCalledTimes(1);
    expect(received).toEqual([result, update]);
  });
});

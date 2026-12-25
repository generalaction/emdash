import type { PendingLease } from '@emdash/shared';
import { waitFor } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import type { LiveSource } from './channel';
import type { Controller } from './controller';
import type { WireMessage, WireTransport } from './protocol';
import { serve } from './serve';

function createTransportHarness() {
  let onMessage: ((message: WireMessage) => void) | undefined;
  const messages: WireMessage[] = [];
  const transport: WireTransport = {
    post(message) {
      messages.push(message);
    },
    onMessage(listener) {
      onMessage = listener;
      return () => {
        if (onMessage === listener) onMessage = undefined;
      };
    },
    onDisconnect() {
      return () => {};
    },
  };
  return {
    transport,
    messages,
    receive(message: WireMessage) {
      onMessage?.(message);
    },
  };
}

function emptyController(overrides: Partial<Controller> = {}): Controller {
  return {
    call: async () => undefined,
    resolveLive: () => null,
    acquireLive: () => null,
    ...overrides,
  };
}

describe('serve protocol compatibility', () => {
  it('replies to a pull for an unknown blob channel', () => {
    const harness = createTransportHarness();
    const stop = serve(harness.transport, emptyController());

    harness.receive({ kind: 'blob-pull', channel: 'missing', credit: 1 });

    expect(harness.messages).toEqual([
      {
        kind: 'blob-error',
        channel: 'missing',
        error: { code: 'DISCONNECTED', message: 'Unknown blob channel' },
      },
    ]);
    stop();
  });

  it('does not detach a live source when the detach has no attachment id', async () => {
    const harness = createTransportHarness();
    const release = vi.fn(async () => {});
    const source: LiveSource = {
      snapshot: () => ({
        generation: 1,
        sequence: 0,
        timestamp: 0,
        data: {},
      }),
      subscribe: async () => () => {},
    };
    const lease: PendingLease<LiveSource> = {
      ready: async () => source,
      release,
    };
    const stop = serve(
      harness.transport,
      emptyController({
        acquireLive: (topic) => (topic === 'live.topic' ? lease : null),
      })
    );

    harness.receive({ kind: 'attach', id: 'attach-1', topic: 'live.topic' });
    await waitFor(() =>
      harness.messages.some((message) => message.kind === 'result' && message.id === 'attach-1')
    );

    harness.receive({ kind: 'detach', topic: 'live.topic' });
    await Promise.resolve();
    expect(release).not.toHaveBeenCalled();

    harness.receive({ kind: 'detach', topic: 'live.topic', attachId: 'attach-1' });
    await waitFor(() => release.mock.calls.length === 1);
    stop();
  });
});

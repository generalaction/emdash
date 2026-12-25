import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPreviewTracker } from './preview-tracker';

describe('createPreviewTracker', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('removes a server after its local port probe fails', async () => {
    vi.useFakeTimers();
    const tracker = createPreviewTracker({
      now: () => 0,
      keyId: (key: string) => key,
      portProbe: async () => false,
      record: (_key, server) => server,
    });
    const source = tracker.sourceFor('script');
    const currentList = () => tracker.list.__stateNode.peek() as Record<string, unknown>;

    source.emitData('ready at http://localhost:3000/\n');
    expect(currentList()).toHaveProperty('script:http::3000');

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(currentList()).toEqual({});
    tracker.dispose();
  });
});

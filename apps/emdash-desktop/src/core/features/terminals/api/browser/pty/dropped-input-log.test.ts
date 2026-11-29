import { beforeEach, describe, expect, it, vi } from 'vitest';
import { log } from '@core/primitives/logging/browser/logger';
import { DroppedInputLog } from './dropped-input-log';

vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));

describe('DroppedInputLog', () => {
  beforeEach(() => vi.mocked(log.warn).mockClear());

  it('reports one warning per episode with totals, and nothing without drops', () => {
    let now = 1_000;
    const dropped = new DroppedInputLog('dropped input', { conversationId: 'c1' }, () => now);
    dropped.flush();
    expect(log.warn).not.toHaveBeenCalled();

    dropped.dropped('ab');
    now = 4_000;
    dropped.dropped('cde');
    dropped.flush();
    dropped.flush();

    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith('dropped input', {
      conversationId: 'c1',
      droppedChunks: 2,
      droppedChars: 5,
      durationMs: 3_000,
    });
  });
});

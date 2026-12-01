import { beforeEach, describe, expect, it, vi } from 'vitest';
import { log } from '@core/primitives/logging/browser/logger';
import { DroppedInputLog, FailedInputLog } from './dropped-input-log';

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

describe('FailedInputLog', () => {
  beforeEach(() => vi.mocked(log.warn).mockClear());

  it('reports one warning per outage with failed call count and first error', () => {
    let now = 2_000;
    const failed = new FailedInputLog('unconfirmed input', { terminalId: 't1' }, () => now);
    failed.flush();
    expect(log.warn).not.toHaveBeenCalled();

    const first = new Error('transport closed');
    const second = new Error('host unavailable');
    failed.failed('a', first);
    now = 5_500;
    failed.failed('bcde', second);
    failed.flush();
    failed.flush();

    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith('unconfirmed input', {
      terminalId: 't1',
      failedCalls: 2,
      failedChars: 5,
      durationMs: 3_500,
      error: first,
    });
  });

  it('does not let a flush on an empty log report the next failure immediately', async () => {
    const failed = new FailedInputLog('unconfirmed input', { terminalId: 't1' }, () => 1_000);
    let rejectSend: ((reason: unknown) => void) | undefined;
    const held = failed.track(
      'held',
      () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject;
        })
    );
    // Recovery flush while the held send is pending and nothing has failed yet.
    failed.flush();
    rejectSend!(new Error('still down'));
    await expect(held).resolves.toBe('unconfirmed');
    expect(log.warn).not.toHaveBeenCalled();

    // Further failures join the same episode instead of warning per keystroke.
    await failed.track('x', async () => ({ success: false, error: new Error('down again') }));
    expect(log.warn).not.toHaveBeenCalled();

    failed.flush();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      'unconfirmed input',
      expect.objectContaining({ failedCalls: 2 })
    );
  });
});

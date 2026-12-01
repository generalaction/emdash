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

  it('writes one line per 30s window and the remainder on flush', async () => {
    let now = 100_000;
    const failed = new FailedInputLog('unconfirmed input', { terminalId: 't1' }, () => now);
    const failing = async () => ({ success: false as const, error: new Error('down') });

    await failed.track('a', failing);
    await failed.track('bc', failing);
    await failed.track('def', failing);
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      'unconfirmed input',
      expect.objectContaining({ failedCalls: 1, failedChars: 1 })
    );

    now += 29_999;
    await failed.track('g', failing);
    expect(log.warn).toHaveBeenCalledOnce();

    now += 1;
    await failed.track('h', failing);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenLastCalledWith(
      'unconfirmed input',
      expect.objectContaining({ failedCalls: 4, failedChars: 7 })
    );

    failed.flush();
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('flush writes the remainder once and nothing when the count is zero', async () => {
    const failed = new FailedInputLog('unconfirmed input', { terminalId: 't1' }, () => 5_000);
    failed.flush();
    expect(log.warn).not.toHaveBeenCalled();

    const first = new Error('transport closed');
    failed.failed('a', first);
    expect(log.warn).toHaveBeenCalledOnce();
    vi.mocked(log.warn).mockClear();

    failed.failed('bcde', new Error('host unavailable'));
    expect(log.warn).not.toHaveBeenCalled();
    failed.flush();
    failed.flush();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith('unconfirmed input', {
      terminalId: 't1',
      failedCalls: 1,
      failedChars: 4,
      durationMs: 0,
      error: expect.any(Error),
    });
  });

  it('ignores sends that were never dispatched', async () => {
    const failed = new FailedInputLog('unconfirmed input', { terminalId: 't1' }, () => 1_000);
    await failed.track('abc', async () => undefined);
    failed.flush();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('reported counts sum to the failure count over a seeded random sequence', async () => {
    let state = 42;
    const random = () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
    let now = 0;
    const failed = new FailedInputLog('unconfirmed input', { terminalId: 't1' }, () => now);
    let failures = 0;
    for (let i = 0; i < 500; i++) {
      now += Math.floor(random() * 20_000);
      if (random() < 0.2) {
        failed.flush();
      } else {
        failures += 1;
        await failed.track('x', async () => ({ success: false as const, error: new Error('x') }));
      }
    }
    failed.flush();
    const reported = vi
      .mocked(log.warn)
      .mock.calls.reduce(
        (sum, [, fields]) => sum + (fields as { failedCalls: number }).failedCalls,
        0
      );
    expect(reported).toBe(failures);
  });
});

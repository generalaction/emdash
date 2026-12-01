import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { log } from '@core/primitives/logging/browser/logger';
import { InputEpisodeLog } from './dropped-input-log';

vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));

describe('InputEpisodeLog dropped input', () => {
  beforeEach(() => vi.mocked(log.warn).mockClear());

  it('reports one warning per episode with totals, and nothing without drops', () => {
    let now = 1_000;
    const dropped = new InputEpisodeLog(
      { dropped: 'dropped input' },
      { conversationId: 'c1' },
      () => now
    );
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

describe('InputEpisodeLog failed input', () => {
  beforeEach(() => vi.mocked(log.warn).mockClear());
  afterEach(() => vi.useRealTimers());

  it('reports one warning per outage with failed call count and first error', () => {
    let now = 2_000;
    const failed = new InputEpisodeLog(
      { failed: 'unconfirmed input' },
      { terminalId: 't1' },
      () => now
    );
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
    const failed = new InputEpisodeLog(
      { failed: 'unconfirmed input' },
      { terminalId: 't1' },
      () => 1_000
    );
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
    await held;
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

  it('reports sends that were never dispatched through the callback, not as failures', async () => {
    const failed = new InputEpisodeLog(
      { failed: 'unconfirmed input' },
      { terminalId: 't1' },
      () => 1_000
    );
    const onNotDispatched = vi.fn();
    await failed.track('abc', async () => undefined, onNotDispatched);
    expect(onNotDispatched).toHaveBeenCalledOnce();
    failed.flush();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('arms the quiet period from a success newer than the last failure', async () => {
    vi.useFakeTimers();
    const failed = new InputEpisodeLog(
      { failed: 'unconfirmed input' },
      { terminalId: 't1' },
      () => 1_000
    );
    const hang = () => new Promise<never>(() => {});
    void failed.track('old', hang);
    await failed.track('a', async () => {
      throw new Error('down');
    });
    await failed.track('b', async () => ({ success: true }));
    expect(log.warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(log.warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(log.warn).not.toHaveBeenCalled();
    // The hung old send is still pending, so the report waits for idle too.
    failed.flush();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('keeps the summary coming when an older send rejects after a newer success', async () => {
    vi.useFakeTimers();
    const failed = new InputEpisodeLog(
      { failed: 'unconfirmed input' },
      { terminalId: 't1' },
      () => 1_000
    );
    let rejectOld: ((reason: unknown) => void) | undefined;
    const old = failed.track(
      'old',
      () =>
        new Promise((_resolve, reject) => {
          rejectOld = reject;
        })
    );
    await failed.track('a', async () => {
      throw new Error('down');
    });
    await failed.track('b', async () => ({ success: true }));
    // The first send now rejects late; dispatched before the success, it must
    // not cancel the quiet period that success armed.
    rejectOld!(new Error('late failure'));
    await old;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      'unconfirmed input',
      expect.objectContaining({ failedCalls: 2 })
    );
  });
});

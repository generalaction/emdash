import { createRoot } from 'solid-js';
import { afterEach, expect, it, vi } from 'vitest';
import { createClipboard } from './use-clipboard';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

it('rejected writeText is handled', async () => {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  vi.stubGlobal('navigator', {
    clipboard: { writeText: () => Promise.reject(new Error('denied')) },
  });
  try {
    await createRoot(async (dispose) => {
      const clipboard = createClipboard();
      clipboard.copy('text');
      await settle();
      await settle();
      expect(unhandled).not.toHaveBeenCalled();
      expect(clipboard.copied()).toBe(false);
      expect(clipboard.failed()).toBe(true);
      dispose();
    });
  } finally {
    process.off('unhandledRejection', unhandled);
  }
});

it('replaces an earlier result and resets after the delay', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('no'));
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await createRoot(async (dispose) => {
    const clipboard = createClipboard(1000);
    clipboard.copy('text');
    await settle();
    expect([clipboard.copied(), clipboard.failed()]).toEqual([true, false]);
    clipboard.copy('text');
    await settle();
    expect([clipboard.copied(), clipboard.failed()]).toEqual([false, true]);
    vi.advanceTimersByTime(1000);
    expect([clipboard.copied(), clipboard.failed()]).toEqual([false, false]);
    dispose();
  });
});

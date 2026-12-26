/**
 * createClipboard — Solid primitive for copy-to-clipboard interactions.
 *
 * @example
 * const { copied, copy } = createClipboard();
 * <button onClick={() => copy(text)}>
 *   {copied() ? 'Copied!' : 'Copy'}
 * </button>
 */

import { createSignal, onCleanup } from 'solid-js';

export type ClipboardState = {
  copied: () => boolean;
  failed: () => boolean;
  copy: (text: string) => void;
};

export function createClipboard(resetMs = 1500): ClipboardState {
  const [result, setResult] = createSignal<'copied' | 'failed' | null>(null);
  let resetTimer: ReturnType<typeof setTimeout> | undefined;

  const show = (next: 'copied' | 'failed'): void => {
    setResult(next);
    if (resetTimer !== undefined) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      setResult(null);
      resetTimer = undefined;
    }, resetMs);
  };

  const copy = (text: string): void => {
    navigator.clipboard.writeText(text).then(
      () => show('copied'),
      () => show('failed')
    );
  };

  onCleanup(() => {
    if (resetTimer !== undefined) clearTimeout(resetTimer);
  });

  return { copied: () => result() === 'copied', failed: () => result() === 'failed', copy };
}

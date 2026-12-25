/**
 * createClipboard — Solid primitive for copy-to-clipboard interactions.
 *
 * Returns { copied, failed, copy } where:
 *   copied — a reactive accessor; true for `resetMs` ms after a successful copy.
 *   failed — a reactive accessor; true for `resetMs` ms after a rejected copy.
 *   copy   — writes text to the clipboard and sets copied or failed.
 *
 * The reset timer is cleaned up on component disposal via onCleanup.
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

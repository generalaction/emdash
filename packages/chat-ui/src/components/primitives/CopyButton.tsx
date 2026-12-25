/**
 * CopyButton — shared copy-to-clipboard button.
 *
 * Two variants:
 *   'inline'  — used in the message footer: text label + icon, appears on group-hover.
 *   'overlay' — used in code blocks: icon-only, absolute positioned top-right.
 *
 * State is managed by createClipboard (Lane B — never touches measure).
 */

import { Show } from 'solid-js';
import { IconCheck } from './icons/IconCheck';
import { IconCopy } from './icons/IconCopy';
import { IconError } from './icons/IconError';
import { createClipboard } from './use-clipboard';
import { copyButtonInline, copyButtonOverlay } from './copy-button.css';

export type CopyButtonProps = {
  text: string;
  variant: 'inline' | 'overlay';
  /** aria-label, followed by the result of the last copy. */
  label: string;
};

export function CopyButton(props: CopyButtonProps) {
  const { copied, failed, copy } = createClipboard();
  const ariaLabel = () =>
    copied() ? `${props.label} — copied` : failed() ? `${props.label} — failed` : props.label;
  const icon = () => (
    <Show when={copied()} fallback={failed() ? <IconError /> : <IconCopy />}>
      <IconCheck />
    </Show>
  );

  if (props.variant === 'overlay') {
    return (
      <button
        type="button"
        class={copyButtonOverlay}
        aria-label={ariaLabel()}
        onClick={() => copy(props.text)}
      >
        {icon()}
      </button>
    );
  }

  return (
    <button
      type="button"
      class={copyButtonInline}
      aria-label={ariaLabel()}
      onClick={() => copy(props.text)}
    >
      {icon()}
      <span>{copied() ? 'Copied' : failed() ? 'Copy failed' : 'Copy'}</span>
    </button>
  );
}

import { STROKE_ICON_PROPS } from './shared';

/** Terminal prompt: execute-command icon used in collapsible card headers. */
export function IconTerminal() {
  return (
    <svg {...STROKE_ICON_PROPS}>
      <path d="M12 19h8" />
      <path d="m4 17 6-6-6-6" />
    </svg>
  );
}

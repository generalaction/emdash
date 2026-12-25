/**
 * layout.css.ts — Composable layout utility classes.
 *
 * Each export is a stable class name built from sx() sprinkle atoms so it
 * participates in the `utilities` layer and can be overridden by a consumer
 * passing additional sx() props. Compose with cx() or spread alongside recipe
 * classes.
 *
 * Usage:
 *   import { truncate } from '@emdash/ui/styles/utilities';
 *   <span className={truncate} />
 */

import { style } from '@vanilla-extract/css';

// ── Text overflow ─────────────────────────────────────────────────────────────

/** Single-line text overflow ellipsis. */
export const truncate = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  minWidth: 0,
});

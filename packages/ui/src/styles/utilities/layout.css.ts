/**
 * layout.css.ts — Composable layout utility classes.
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

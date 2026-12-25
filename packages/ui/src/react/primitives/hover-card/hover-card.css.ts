import { style } from '@vanilla-extract/css';
import { vars } from '@theme/core/contract/contract.css';

/** Style of the HoverCard popup. */
export const hoverCardDefault = style({
  width: 'auto',
  padding: 0,
  color: vars.foreground,
});

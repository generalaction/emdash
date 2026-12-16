import { globalStyle, style } from '@vanilla-extract/css';
import { vars } from '@styles/theme.css';
import { createVariableThemeContract } from '@styles/variable-theme-contract.css';

// ── Runtime geometry contract ─────────────────────────────────────────────────

export type ToolGroupStyleVars = {
  height: number;
};

export const toolGroupCardVars = createVariableThemeContract<ToolGroupStyleVars>({
  height: null,
});

/**
 * Root container clipped to the measured composite height.
 * overflow:hidden ensures transient measure-vs-render desync degrades to
 * clipping rather than overflowing into the next row.
 */
export const toolGroupRoot = style({
  height: toolGroupCardVars.height,
  overflow: 'hidden',
});

export const ACTIVITY_SCROLLBAR_WIDTH = 8;

export const activityDetails = style({
  overflowX: 'hidden',
  overflowY: 'auto',
  // Keep the native scrollbar width in sync with the children's measured width.
  scrollbarWidth: 'auto',
});

globalStyle(`${activityDetails}::-webkit-scrollbar`, {
  width: `${ACTIVITY_SCROLLBAR_WIDTH}px`,
});

globalStyle(`${activityDetails}::-webkit-scrollbar-thumb`, {
  backgroundColor: vars.border,
  borderRadius: '4px',
});

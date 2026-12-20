import { style } from '@vanilla-extract/css';
import '@styles/layers.css';
import { vars } from '@theme/core/contract/contract.css';
import { tokenVars } from '@theme/tokens.css';

export const card = style({
  minWidth: 0,
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  containerType: 'inline-size',
  gap: '0.75rem',
});

export const row = style({
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: '0.75rem',
  width: '100%',
  borderRadius: tokenVars.radiusLg,
  '@container': {
    '(width < 22rem)': { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' },
  },
});

export const rowBody = style({
  display: 'flex',
  minWidth: 0,
  flex: '1 1 16rem',
  flexDirection: 'column',
  gap: '0.25rem',
});

// Let the browser wrap the two sizing strings in the same cell as the live text.
// Hidden generated content takes up space but isn't read, copied or selectable.
const copySlot = style({
  display: 'grid',
  overflowWrap: 'anywhere',
  '::before': { gridArea: '1 / 1', visibility: 'hidden', content: 'attr(data-sizer)' },
  '::after': { gridArea: '1 / 1', visibility: 'hidden', content: 'attr(data-alternate-sizer)' },
});

export const copy = style({ gridArea: '1 / 1' });

export const rowTitle = style([
  copySlot,
  {
    // Keep a short title next to its description if the sizing title wraps.
    alignItems: 'end',
    fontSize: tokenVars.textBase,
    fontWeight: 400,
    color: vars.foreground,
  },
]);

export const rowDescription = style([
  copySlot,
  {
    fontSize: tokenVars.textSm,
    fontVariantNumeric: 'tabular-nums',
    color: vars.foregroundMuted,
  },
]);

export const rowControls = style({
  marginInlineStart: 'auto',
  flexShrink: 0,
  display: 'grid',
  justifyItems: 'end',
  inlineSize: 'min(9rem, 100%)',
  '@container': {
    '(width < 22rem)': { marginInlineStart: 0, justifyItems: 'start' },
  },
});

export const action = style({
  '@container': {
    '(width < 9rem)': {
      minInlineSize: 0,
      minBlockSize: '3lh',
    },
  },
});

export const actionLabel = style({
  fontVariantNumeric: 'tabular-nums',
  '@container': {
    '(width < 9rem)': { whiteSpace: 'normal', overflowWrap: 'anywhere' },
  },
});

export const percentDigits = style({
  display: 'inline-block',
  whiteSpace: 'nowrap',
  textAlign: 'end',
  // Reserve the rendered width of three tabular digits without adding a line of height.
  '::before': { content: '"100"', display: 'block', blockSize: 0, visibility: 'hidden' },
});

export const errorPanel = style({
  display: 'flex',
  flexDirection: 'column',
  gap: '0.5rem',
  minWidth: 0,
  padding: '0.75rem',
  borderRadius: tokenVars.radiusMd,
  backgroundColor: vars.backgroundError,
  color: vars.foregroundError,
});

export const errorMessage = style({
  fontSize: tokenVars.textSm,
  lineHeight: 1.5,
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
  userSelect: 'text',
});

export const errorActions = style({
  display: 'flex',
  alignItems: 'flex-start',
  flexWrap: 'wrap',
  gap: '0.5rem',
});

export const errorDetails = style({
  flex: '1 1 12rem',
  minWidth: 0,
  fontSize: tokenVars.textSm,
});

export const errorSummary = style({
  cursor: 'pointer',
  paddingBlock: '0.25rem',
});

export const errorDetailsText = style({
  marginTop: '0.5rem',
  maxHeight: '12rem',
  overflowY: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  lineHeight: 1.5,
  userSelect: 'text',
});

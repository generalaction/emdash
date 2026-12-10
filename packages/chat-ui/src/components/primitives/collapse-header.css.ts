import { style } from '@vanilla-extract/css';
import { sx } from '@styles/sprinkles.css';
import { vars } from '@styles/theme.css';

export const collapseRow = sx({
  display: 'flex',
  alignItems: 'center',
  gap: '1.5',
  cursor: 'pointer',
  color: 'fgPassive',
  userSelect: 'none',
});

export const collapseRowHover = style({
  selectors: {
    '&:hover': { color: vars.fgMuted },
  },
});

/** Combined class for the header row element. */
export const collapseHeader = style([
  collapseRow,
  collapseRowHover,
  { fontSize: vars.typeBodyFontSize },
]);

export const compactHeader = style({
  borderRadius: '4px',
  selectors: {
    '&:focus-visible': { outline: `1px solid ${vars.fgMuted}`, outlineOffset: '-1px' },
  },
});

export const headerIcon = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: '18px',
  flexShrink: 0,
});

export const truncateLabel = style({
  color: vars.fgMuted,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const chevron = style({
  display: 'inline-block',
  fontSize: '10px',
  flexShrink: 0,
  transition: 'transform 150ms ease-out',
});

export const chevronExpanded = style({
  transform: 'rotate(90deg)',
});

export const collapseStatusError = style({
  marginLeft: 'auto',
  display: 'flex',
  color: vars.fgError,
});

export const collapseStatusPermission = style({
  marginLeft: 'auto',
  display: 'flex',
  color: '#eab308',
});

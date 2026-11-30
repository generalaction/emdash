import { keyframes, style } from '@vanilla-extract/css';
import { vars } from '@styles/theme.css';

export const SUBAGENT_SESSION_ROW_H = 52;

export const row = style({
  display: 'flex',
  alignItems: 'center',
  gap: '12px',
  width: '100%',
  height: `${SUBAGENT_SESSION_ROW_H}px`,
  padding: '0 8px',
  border: 'none',
  borderRadius: vars.radiusMd,
  background: 'transparent',
  color: vars.fgBody,
  textAlign: 'left',
  font: 'inherit',
  cursor: 'pointer',
  userSelect: 'none',
  selectors: {
    '&:hover': { background: vars.bg1 },
    '&:focus-visible': { outline: `2px solid ${vars.link}`, outlineOffset: '-2px' },
  },
});

export const avatar = style({
  position: 'relative',
  flexShrink: 0,
  width: '24px',
  height: '24px',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
});

export const avatarIcon = style({
  width: '24px',
  height: '24px',
  objectFit: 'contain',
});

export const avatarFallback = style({
  fontSize: '12px',
  fontWeight: 600,
  color: vars.fgMuted,
});

const pulse = keyframes({
  '0%, 100%': { opacity: 1 },
  '50%': { opacity: 0.45 },
});

export const statusDot = style({
  position: 'absolute',
  right: '-3px',
  bottom: '-3px',
  width: '8px',
  height: '8px',
  borderRadius: vars.radiusFull,
  border: `2px solid ${vars.bg}`,
  boxSizing: 'content-box',
});

export const statusDotRunning = style([
  statusDot,
  { background: vars.link, animation: `${pulse} 1.6s ease-in-out infinite` },
]);
export const statusDotDone = style([statusDot, { background: vars.diffAdded }]);
export const statusDotFailed = style([statusDot, { background: vars.fgError }]);
export const statusDotStopped = style([statusDot, { background: vars.fgPassive }]);

export const text = style({
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
  flex: 1,
  gap: '2px',
});

const oneLine = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  minWidth: 0,
});

export const title = style([
  oneLine,
  { fontSize: vars.typeBodyFontSize, fontWeight: 600, color: vars.fgBody },
]);

export const subtitle = style([oneLine, { fontSize: '12px', color: vars.fgMuted }]);

export const meta = style({
  display: 'flex',
  alignItems: 'center',
  gap: '12px',
  flexShrink: 0,
  fontSize: vars.typeBodyFontSize,
  color: vars.fgMuted,
  fontVariantNumeric: 'tabular-nums',
});

export const chevron = style({
  color: vars.fgPassive,
  fontSize: '16px',
  lineHeight: 1,
});

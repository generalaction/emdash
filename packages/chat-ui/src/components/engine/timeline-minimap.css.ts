import { style } from '@vanilla-extract/css';
import { MINIMAP_MARK_WIDTH, MINIMAP_IDLE_WIDTH } from './timeline-minimap';
import { vars } from '../../styles/theme.css';

const NAVIGATION_WIDTH = 16;

export const minimap = style({
  position: 'absolute',
  inset: '0 auto 0 0',
  width: '100%',
  containerType: 'inline-size',
  zIndex: 12,
  pointerEvents: 'none',
  userSelect: 'none',
  selectors: {
    '&[data-persistent="false"]': {
      opacity: 0,
    },
    '&[data-persistent="false"]:hover, &[data-persistent="false"]:focus-within': {
      opacity: 1,
    },
  },
  '@media': {
    '(pointer: coarse)': {
      selectors: {
        '&[data-persistent="false"]': { display: 'none' },
      },
    },
  },
});

export const rail = style({
  position: 'absolute',
  top: '50%',
  transform: 'translateY(-50%)',
});

export const hitTarget = style({
  position: 'absolute',
  inset: 0,
  width: '100%',
  color: vars.fg,
  background: 'none',
  border: 0,
  padding: 0,
  cursor: 'pointer',
  selectors: {
    '&::before': { content: '""', position: 'absolute', inset: '-4px 0' },
    '&:focus-visible': { outline: `1px solid ${vars.link}`, outlineOffset: 3 },
  },
});

export const mark = style({
  position: 'absolute',
  left: 0,
  height: 2,
  width: MINIMAP_MARK_WIDTH,
  borderRadius: vars.radiusFull,
  background: vars.fg,
  pointerEvents: 'none',
  opacity: 0.18,
  transformOrigin: 'left center',
  transition: 'transform 150ms, opacity 150ms',
  selectors: {
    '&[data-in-view="true"], &[data-current="true"]': { opacity: 0.55 },
  },
  '@media': { '(prefers-reduced-motion: reduce)': { transition: 'none' } },
});

export const preview = style({
  position: 'absolute',
  left: 32,
  transform: 'translateY(-50%)',
  width: 280,
  maxWidth: 'calc(100cqw - 72px)',
  boxSizing: 'border-box',
  padding: '7px 10px',
  textAlign: 'left',
  color: vars.fg,
  background: vars.bg1,
  border: `1px solid ${vars.border}`,
  borderRadius: vars.radiusMd,
  boxShadow: '0 4px 16px rgba(0, 0, 0, 0.15)',
  fontSize: '0.75rem',
  lineHeight: 1.4,
  pointerEvents: 'none',
});

export const previewPrompt = style({
  display: 'block',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontWeight: 600,
});

export const previewReply = style({
  marginTop: 4,
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 3,
  overflow: 'hidden',
  color: vars.fgMuted,
});

export const navigation = style({
  position: 'absolute',
  left: 0,
  width: NAVIGATION_WIDTH,
  height: 20,
  display: 'grid',
  placeItems: 'center',
  padding: 0,
  border: 0,
  background: 'none',
  color: vars.fgMuted,
  cursor: 'pointer',
  opacity: 0,
  selectors: {
    '&[data-direction="previous"]': { bottom: 'calc(100% + 4px)' },
    '&[data-direction="next"]': { top: 'calc(100% + 4px)' },
    [`${minimap}:hover &:enabled, ${minimap}:focus-within &:enabled`]: { opacity: 1 },
  },
});

export const navigationIcon = style({
  transform: `translateX(${(MINIMAP_IDLE_WIDTH - NAVIGATION_WIDTH) / 2}px)`,
});

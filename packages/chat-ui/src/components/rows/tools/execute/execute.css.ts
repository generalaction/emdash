import { globalStyle, style } from '@vanilla-extract/css';
import { vars } from '@styles/theme.css';

// ── Body ──────────────────────────────────────────────────────────────────────

export const compactExecuteBody = style({
  background: vars.bg2,
  borderRadius: '4px',
});

// ── Header ────────────────────────────────────────────────────────────────────

/** Header title when it shows the command itself (no provider description). */
export const executeHeaderCommand = style({
  display: 'block',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: vars.typeCodeFontSize,
  fontFamily: vars.typeCodeFontFamily,
});

// ── Line ──────────────────────────────────────────────────────────────────────

export const executeLine = style({
  fontSize: vars.typeCodeFontSize,
  fontWeight: vars.typeCodeFontWeight,
  fontFamily: vars.typeCodeFontFamily,
  lineHeight: vars.typeCodeLineHeight,
});

export const executeCommand = style({
  color: vars.fg,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
});

export const executeOutput = style({
  marginTop: vars.typeCodeLineHeight,
  boxSizing: 'border-box',
  overflowX: 'auto',
  // Use the same scrollbar dimensions in the view and the transcript measurement.
  scrollbarWidth: 'auto',
  color: vars.fgMuted,
  whiteSpace: 'pre',
});

export const executeOutputLine = style({
  minHeight: vars.typeCodeLineHeight,
});

globalStyle(`${executeOutput}::-webkit-scrollbar`, {
  width: 'var(--execute-scrollbar-size)',
  height: 'var(--execute-scrollbar-size)',
});

globalStyle(`${executeOutput}::-webkit-scrollbar-thumb`, {
  backgroundColor: vars.border,
  borderRadius: '4px',
});

export const executeTruncatedLine = style({
  color: vars.fgPassive,
  fontStyle: 'italic',
  userSelect: 'none',
});

globalStyle(`${executeCommand} span`, {
  color: 'var(--shiki-light)',
});

globalStyle(`.emdark ${executeCommand} span`, {
  color: 'var(--shiki-dark)',
});

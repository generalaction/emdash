import { style } from '@vanilla-extract/css';
import { popupSurface } from '@styles/recipes/popup-surface.css';
import { vars } from '@theme/core/contract/contract.css';
import { tokenVars } from '@theme/tokens.css';

export const positioner = style({
  isolation: 'isolate',
  zIndex: 50,
});

export const popupContent = style([
  popupSurface,
  {
    display: 'flex',
    overflow: 'hidden',
    flexDirection: 'column',
    gap: '1rem',
    border: `1px solid ${vars.border}`,
    padding: '1rem',
    fontSize: tokenVars.textSm,
    boxShadow: vars.shadowSm,
  },
]);

export const popoverHeader = style({
  display: 'flex',
  flexDirection: 'column',
  gap: '0.25rem',
  fontSize: tokenVars.textSm,
});

export const popoverTitle = style({
  fontWeight: 400,
});

export const popoverDescription = style({
  color: vars.foregroundMuted,
});

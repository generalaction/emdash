import { style } from '@vanilla-extract/css';
import { messageGroup } from '@components/primitives/copy-button.css';
import { vars } from '@styles/theme.css';

export const assistantOuter = style([messageGroup, { position: 'relative', color: vars.fgBody }]);

export const srOnly = style({
  position: 'absolute',
  width: '1px',
  height: '1px',
  padding: 0,
  margin: '-1px',
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  borderWidth: 0,
});

// Assistant-only strict containment keeps mirror text layout from invalidating
// sibling blocks while preserving a single normal text node for AT and Range selection.
export const assistantSrOnly = style({
  contain: 'strict',
});

export const footerRow = style({
  display: 'flex',
  alignItems: 'center',
  position: 'absolute',
  bottom: 0,
  left: 0,
  right: 0,
});

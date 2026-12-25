/**
 * sprinkles.css.ts — atomic CSS utilities replacing Tailwind.
 *
 * Covers the recurring utility patterns in ~25 chat-ui components.
 * Component-specific one-off rules use VE style() / recipe() directly
 * in companion *.css.ts files.
 *
 * Usage:
 *   import { sx } from '../../styles/sprinkles.css';
 *   class={sx({ display: 'flex', alignItems: 'center', color: 'fgPassive' })}
 */

import { createSprinkles, defineProperties } from '@vanilla-extract/sprinkles';
import { vars } from './theme.css';

// ── Layout ────────────────────────────────────────────────────────────────────

const layoutProps = defineProperties({
  properties: {
    display: ['flex'],
    alignItems: ['center'],
  },
});

// ── Spacing ───────────────────────────────────────────────────────────────────

const spacingProps = defineProperties({
  properties: {
    gap: { '1.5': '6px' },
  },
});

// ── Typography ─────────────────────────────────────────────────────────────────

const typographyProps = defineProperties({
  properties: {
    fontSize: { sm: '0.875rem' },
    userSelect: ['none'],
    cursor: ['pointer'],
  },
});

// ── Colors ────────────────────────────────────────────────────────────────────

const colorProps = defineProperties({
  properties: {
    color: { fgPassive: vars.fgPassive },
    borderColor: { border: vars.border },
  },
});

// ── Combined sprinkles function ───────────────────────────────────────────────

export const sx = createSprinkles(layoutProps, spacingProps, typographyProps, colorProps);

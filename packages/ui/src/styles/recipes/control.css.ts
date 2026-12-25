/**
 * controlVariants — Vanilla Extract recipe for the control primitives (Button, Toggle, Tabs, etc.).
 */

import { globalStyle, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import type { RecipeVariants } from '@vanilla-extract/recipes';
import { vars } from '@theme/core/contract/contract.css';
import { tokenVars } from '@theme/tokens.css';

const focusRing = {
  borderColor: vars.borderPrimary,
  boxShadow: `0 0 0 3px color-mix(in srgb, ${vars.borderPrimary} 30%, transparent)`,
} as const;

const secondaryBackground = `color-mix(in srgb, ${vars.foreground} 6%, transparent)`;
const secondaryBackgroundHover = `color-mix(in srgb, ${vars.foreground} 9%, transparent)`;
const secondaryBackgroundSelected = `color-mix(in srgb, ${vars.foreground} 12%, transparent)`;
const primaryButtonBackgroundPressed = `color-mix(in srgb, black 10%, ${vars.primaryButtonBackground})`;

const inlineControlSize = {
  height: 'auto',
  gap: '0.25rem',
  border: 'none',
  backgroundColor: 'transparent',
  padding: 0,
} as const;

/** States that show an un-toned control as active. */
const ACTIVE_STATES = [
  '[aria-expanded="true"]',
  '[aria-pressed="true"]',
  '[aria-selected="true"]',
  '[data-pressed]',
  '[data-selected]',
  '[data-popup-open]',
  '[data-active="true"]',
];

/** Toned ghost controls react to fewer states: not to aria-expanded or data-selected. */
const TONED_ACTIVE_STATES = [
  '[data-active="true"]',
  '[aria-pressed="true"]',
  '[aria-selected="true"]',
  '[data-pressed]',
  '[data-popup-open]',
];

type StateStyle = { backgroundColor: string; color?: string };

const onStates = (states: string[], rule: StateStyle): Record<string, StateStyle> =>
  Object.fromEntries(states.map((state) => [`&${state}`, rule]));

const ghostTones = {
  destructive: {
    foreground: vars.foregroundDestructive,
    hover: vars.surfaceDestructiveHover,
    selected: vars.surfaceDestructiveSelected,
  },
  warning: {
    foreground: vars.foregroundWarning,
    hover: vars.surfaceWarningHover,
    selected: vars.surfaceWarningSelected,
  },
  info: {
    foreground: vars.foregroundInfo,
    hover: vars.surfaceInfoHover,
    selected: vars.surfaceInfoSelected,
  },
  success: {
    foreground: vars.foregroundSuccess,
    hover: vars.surfaceSuccessHover,
    selected: vars.surfaceSuccessSelected,
  },
};

// Pre-create base style so we can attach globalStyle child selectors
const controlBase = style({
  display: 'inline-flex',
  flexShrink: 0,
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: tokenVars.radiusLg,
  border: '1px solid transparent',
  backgroundClip: 'padding-box',
  fontSize: tokenVars.textSm,
  fontWeight: 400,
  whiteSpace: 'nowrap',
  transition: 'all 150ms',
  outline: 'none',
  userSelect: 'none',
  selectors: {
    '&:focus-visible': focusRing,
    '&:disabled': { pointerEvents: 'none', opacity: 0.5 },
    '&[data-disabled]': { pointerEvents: 'none', opacity: 0.5 },
  },
});
globalStyle(`${controlBase} svg`, { pointerEvents: 'none', flexShrink: 0 });
globalStyle(`${controlBase} svg:not([class*='size-'])`, { width: '1rem', height: '1rem' });

// Pre-create xs size style for its svg override
const xsSizeBase = style({
  height: '1.5rem',
  gap: '0.25rem',
  paddingLeft: '0.5rem',
  paddingRight: '0.5rem',
  fontSize: tokenVars.textXs,
  borderRadius: tokenVars.radiusMd,
});
globalStyle(`${xsSizeBase} svg:not([class*='size-'])`, { width: '0.75rem', height: '0.75rem' });

export const controlVariants = recipe({
  base: controlBase,

  variants: {
    variant: {
      ghost: {
        // Transparent at rest: blend into the surface behind us, only tinting
        // on interaction via the surface cascade vars below.
        backgroundColor: 'transparent',
        color: vars.foregroundMuted,
        selectors: {
          '&:hover': { backgroundColor: vars.surfaceHover, color: vars.foreground },
          ...onStates(ACTIVE_STATES, {
            backgroundColor: vars.surfaceSelected,
            color: vars.foreground,
          }),
        },
      },
      primary: {
        backgroundColor: vars.primaryButtonBackground,
        color: vars.primaryButtonForeground,
        borderColor: vars.primaryButtonBorder,
        selectors: {
          '&:hover': { backgroundColor: vars.primaryButtonBackgroundHover },
          '&:active': { backgroundColor: primaryButtonBackgroundPressed },
          '&[aria-expanded="true"]': { backgroundColor: vars.primaryButtonBackgroundHover },
          '&[aria-pressed="true"]': { backgroundColor: primaryButtonBackgroundPressed },
          '&[aria-selected="true"]': { backgroundColor: primaryButtonBackgroundPressed },
          '&[data-pressed]': { backgroundColor: primaryButtonBackgroundPressed },
          '&[data-selected]': { backgroundColor: primaryButtonBackgroundPressed },
          '&[data-popup-open]': { backgroundColor: vars.primaryButtonBackgroundHover },
          '&[data-active="true"]': { backgroundColor: primaryButtonBackgroundPressed },
        },
      },
      secondary: {
        backgroundColor: secondaryBackground,
        color: vars.foregroundMuted,
        borderColor: vars.border,
        selectors: {
          '&:hover': {
            backgroundColor: secondaryBackgroundHover,
            color: vars.foregroundMuted,
          },
          '&:active': {
            backgroundColor: secondaryBackgroundSelected,
            color: vars.foregroundMuted,
          },
          ...onStates(ACTIVE_STATES, {
            backgroundColor: secondaryBackgroundSelected,
            color: vars.foregroundMuted,
          }),
        },
      },
    },

    tone: {
      neutral: {},
      destructive: {},
      warning: {},
      info: {},
      success: {},
    },

    // Four-step control scale: xs 24px / sm 28px / base 32px / lg 40px.
    size: {
      base: {
        height: '2rem',
        gap: '0.375rem',
        paddingLeft: '0.625rem',
        paddingRight: '0.625rem',
      },
      xs: xsSizeBase,
      sm: {
        height: '1.75rem',
        gap: '0.25rem',
        paddingLeft: '0.625rem',
        paddingRight: '0.625rem',
        borderRadius: tokenVars.radiusMd,
      },
      lg: {
        height: '2.5rem',
        gap: '0.375rem',
        paddingLeft: '0.625rem',
        paddingRight: '0.625rem',
      },
      link: {
        ...inlineControlSize,
        color: vars.foreground,
        selectors: {
          '&:hover': {
            textDecoration: 'underline',
            textUnderlineOffset: '2px',
          },
        },
      },
      text: inlineControlSize,
    },

    icon: {
      true: {},
    },
    kbd: {
      true: {},
    },
  },

  compoundVariants: [
    // Inline actions: keep transparent background across all interaction states so the ghost
    // hover colour never bleeds through. Compound variants emit after regular variants, giving
    // them the winning source-order position at equal specificity.
    ...(['link', 'text'] as const).map((size) => ({
      variants: { variant: 'ghost' as const, size },
      style: {
        backgroundColor: 'transparent',
        selectors: {
          '&:hover': { backgroundColor: 'transparent' },
          ...onStates(ACTIVE_STATES, { backgroundColor: 'transparent' }),
        },
      },
    })),
    // ghost + tone
    ...(['destructive', 'warning', 'info', 'success'] as const).map((tone) => {
      const { foreground, hover, selected } = ghostTones[tone];
      return {
        variants: { variant: 'ghost' as const, tone },
        style: {
          color: foreground,
          selectors: {
            '&:hover': { backgroundColor: hover, color: foreground },
            ...onStates(TONED_ACTIVE_STATES, { backgroundColor: selected }),
          },
        },
      };
    }),
    // primary + destructive
    {
      variants: { variant: 'primary', tone: 'destructive' },
      style: {
        backgroundColor: vars.backgroundDestructive,
        color: vars.foregroundDestructive,
        borderColor: vars.borderDestructive,
        selectors: {
          '&:hover': { backgroundColor: vars.surfaceDestructiveHover },
          '&:active': { backgroundColor: vars.surfaceDestructiveSelected },
          '&[data-active="true"]': { backgroundColor: vars.surfaceDestructiveSelected },
          '&[data-pressed]': { backgroundColor: vars.surfaceDestructiveSelected },
          '&:focus-visible': {
            borderColor: `color-mix(in srgb, ${vars.borderDestructive} 40%, transparent)`,
            boxShadow: `0 0 0 3px color-mix(in srgb, ${vars.borderDestructive} 20%, transparent)`,
          },
        },
      },
    },
    // icon + base → 2rem square
    {
      variants: { icon: true, size: 'base' },
      style: { width: '2rem', height: '2rem', paddingLeft: 0, paddingRight: 0 },
    },
    // icon + xs → 1.5rem square
    {
      variants: { icon: true, size: 'xs' },
      style: { width: '1.5rem', height: '1.5rem', paddingLeft: 0, paddingRight: 0 },
    },
    // icon + sm → 1.75rem square
    {
      variants: { icon: true, size: 'sm' },
      style: { width: '1.75rem', height: '1.75rem', paddingLeft: 0, paddingRight: 0 },
    },
    // icon + lg → 2.5rem square
    {
      variants: { icon: true, size: 'lg' },
      style: { width: '2.5rem', height: '2.5rem', paddingLeft: 0, paddingRight: 0 },
    },
    // kbd + base → align the trailing shortcut and keep the text-to-kbd gap
    // equal to the right padding so the Kbd sits in a balanced right-side slot.
    {
      variants: { kbd: true, size: 'base' },
      style: { gap: tokenVars.space2, paddingRight: tokenVars.space1_5 },
    },
    {
      variants: { kbd: true, size: 'lg' },
      style: { gap: tokenVars.space2, paddingRight: tokenVars.space1_5 },
    },
    // kbd + xs / sm → smaller right-side slot for the smaller buttons.
    {
      variants: { kbd: true, size: 'xs' },
      style: { gap: '6px', paddingRight: '2.5px' },
    },
    {
      variants: { kbd: true, size: 'sm' },
      style: { gap: '6px', paddingRight: tokenVars.space1 },
    },
  ],

  defaultVariants: {
    variant: 'ghost',
    tone: 'neutral',
    size: 'base',
    icon: false,
    kbd: false,
  },
});

export type ControlVariantProps = NonNullable<RecipeVariants<typeof controlVariants>>;

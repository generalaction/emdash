import { style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import type { RecipeVariants } from '@vanilla-extract/recipes';

// ── Root outer / scroll container ─────────────────────────────────────────────

export const outer = style({
  display: 'flex',
  height: '100%',
  minHeight: 0,
  width: '100%',
  flex: '1 1 0%',
  flexDirection: 'column',
  overflow: 'hidden',
});

// Below 44rem the standard grid leaves less than 23rem for page content.
// Keep the titlebar clear and place the menu in the sticky header’s 2.5rem inset.
export const narrowSidebar = 'page-with-sidebar (width < 44rem)';
export const responsive = style({ container: 'page-with-sidebar / inline-size' });

export const scroll = style({
  '@container': {
    [narrowSidebar]: { marginTop: '2.5rem' },
  },
  selectors: { [`${responsive} > &`]: { scrollPaddingTop: '9rem' } },
  height: '100%',
  overflowX: 'hidden',
  overflowY: 'auto',
  scrollbarGutter: 'stable',
});

// ── Centered page container ───────────────────────────────────────────────────

/** Sidebar + content two-column grid (Library / Settings style). */
export const containerGrid = style({
  marginLeft: 'auto',
  marginRight: 'auto',
  width: '100%',
  maxWidth: '1060px',
  paddingLeft: '2rem',
  paddingRight: '2rem',
  display: 'grid',
  gridTemplateColumns: '13rem minmax(0, 1fr)',
  gap: '2rem',
  '@container': {
    [narrowSidebar]: { gridTemplateColumns: 'minmax(0, 1fr)', paddingInline: 0, gap: 0 },
  },
});

/** Single centered column (Automations style). */
export const containerSingle = style({
  marginLeft: 'auto',
  marginRight: 'auto',
  width: '100%',
  maxWidth: '56rem', // ~896px = Tailwind max-w-4xl
  paddingLeft: '2rem',
  paddingRight: '2rem',
});

// ── Content container recipe ──────────────────────────────────────────────────

export const content = recipe({
  base: {
    marginLeft: 'auto',
    marginRight: 'auto',
    width: '100%',
    paddingLeft: '1rem',
    paddingRight: '1rem',
    '@container': {
      [narrowSidebar]: { gridArea: '1 / 1' },
    },
  },
  variants: {
    maxWidth: {
      '3xl': { maxWidth: '48rem' },
      '4xl': { maxWidth: '56rem' },
    },
  },
  defaultVariants: {
    maxWidth: '4xl',
  },
});

export type ContentVariants = NonNullable<RecipeVariants<typeof content>>;

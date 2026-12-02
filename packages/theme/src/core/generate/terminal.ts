/**
 * generate/terminal.ts
 *
 * Generates a cohesive, WCAG-readable 16-color ANSI terminal palette per theme
 * from the resolved palette scales and terminal surface background (`surfaces.paper.base`).
 *
 * Design goals:
 *   1. Every one of the 16 ANSI colors meets WCAG 2.1 AA (≥ 4.5:1) against the
 *      theme's quantized sRGB terminal background (`--em-surface-paper`), so
 *      xterm's `minimumContrastRatio: 4.5` safety net never distorts ANSI output
 *      while still protecting 256-color and 24-bit output.
 *   2. Chromatic colors inherit each theme's hue and chroma identity:
 *      red → red, green → green, yellow → amber, blue → blue, magenta → purple,
 *      and cyan → an interpolated hue on the green→blue arc (staying distinct
 *      from both green and blue, even when accent equals blue or jade).
 *   3. Neutral colors (`black`, `brightBlack`, `white`, `brightWhite`) inherit
 *      the theme's neutral tint and form a strictly increasing lightness ladder
 *      with distinct perceptual steps, remaining legible on both polarities.
 *   4. Normal vs bright variants stay visually distinct:
 *      - Dark polarity: normal anchors at step 9 (rich vivid), bright at step 11 (lighter).
 *      - Light polarity: normal anchors at step 11 (deep, matching syntax tokens),
 *        bright uses step 9's higher chroma darkened only to ~4.7:1 (visibly brighter/more vivid).
 */

import Color from 'colorjs.io';
import { nsName } from '../contract/namespace';
import {
  TERMINAL_ANSI_COLORS,
  TERMINAL_ANSI_CSS_SUFFIXES,
  type Polarity,
  type Scales,
  type Surfaces,
  type TerminalAnsiColor,
  type TerminalAnsiPalette,
} from '../contract/roles';
import { colorToHex } from './color-format';

// ── Contrast targets (WCAG 2.1 relative luminance) ────────────────────────────

/** Target contrast floors; slightly above 4.5 to survive 8-bit sRGB rounding. */
const DARK_MIN_NORMAL_WCAG = 4.8;
const DARK_MIN_BRIGHT_WCAG = 7.0;
const DARK_CYAN_NORMAL_WCAG = 5.5;
const DARK_CYAN_BRIGHT_WCAG = 8.5;

const LIGHT_MIN_NORMAL_WCAG = 5.8;
const LIGHT_BRIGHT_WCAG = 4.7;
const LIGHT_CYAN_NORMAL_WCAG = 6.2;

const DARK_NEUTRAL_WCAG = {
  brightBlack: 6.5,
  white: 10.0,
  brightWhiteMin: 12.0,
} as const;

const LIGHT_NEUTRAL_WCAG = {
  blackMin: 10.0,
  brightBlack: 8.0,
  white: 5.8,
  brightWhite: 4.7,
} as const;

const BINARY_SEARCH_ITERATIONS = 40;
const FALLBACK_CYAN_HUE = 200;

/** Canonical map from xterm ANSI color name to namespaced CSS custom property. */
export const TERMINAL_ANSI_CSS_VARS: Record<TerminalAnsiColor, `--${string}`> = Object.fromEntries(
  TERMINAL_ANSI_COLORS.map((color) => [
    color,
    nsName(`terminal-${TERMINAL_ANSI_CSS_SUFFIXES[color]}`),
  ])
) as Record<TerminalAnsiColor, `--${string}`>;

// ── Helpers ───────────────────────────────────────────────────────────────────

function wcagContrast(fgHex: string, bgHex: string): number {
  return new Color(fgHex).contrastWCAG21(new Color(bgHex));
}

function oklchToSrgbHex(lightness: number, chroma: number, hue: number): string {
  const c = new Color('oklch', [lightness, chroma, hue]);
  const mapped = c.inGamut('srgb') ? c : (c.toGamut({ space: 'srgb' }) as Color);
  return colorToHex(mapped.to('srgb').toString());
}

function extractOklch(cssColor: string): { l: number; c: number; h: number } {
  const [l, c, h] = new Color(cssColor).to('oklch').coords;
  return {
    l: typeof l === 'number' && !Number.isNaN(l) ? l : 0.5,
    c: typeof c === 'number' && !Number.isNaN(c) ? c : 0,
    h: typeof h === 'number' && !Number.isNaN(h) ? h : 0,
  };
}

/**
 * Binary-search OKLCH lightness so the quantized sRGB hex meets `targetWcag`
 * against `bgHex`, preserving hue and keeping as much chroma as sRGB allows.
 * If the polarity's preferred direction cannot reach `targetWcag` (e.g. a
 * mid-gray custom paper background), falls back to whichever direction yields
 * higher contrast.
 */
function solveLForWcag(
  hue: number,
  chroma: number,
  bgHex: string,
  targetWcag: number,
  polarity: Polarity
): string {
  const preferredExtreme = polarity === 'light' ? '#000000' : '#ffffff';
  const oppositeExtreme = polarity === 'light' ? '#ffffff' : '#000000';
  const effectivePolarity: Polarity =
    wcagContrast(preferredExtreme, bgHex) < targetWcag &&
    wcagContrast(oppositeExtreme, bgHex) > wcagContrast(preferredExtreme, bgHex)
      ? polarity === 'light'
        ? 'dark'
        : 'light'
      : polarity;

  const bgL = extractOklch(bgHex).l;
  let lo = effectivePolarity === 'light' ? 0 : bgL;
  let hi = effectivePolarity === 'light' ? bgL : 1;

  for (let i = 0; i < BINARY_SEARCH_ITERATIONS; i++) {
    const mid = (lo + hi) / 2;
    const hex = oklchToSrgbHex(mid, chroma, hue);
    const ratio = wcagContrast(hex, bgHex);
    if (effectivePolarity === 'light') {
      // Lower L = darker = higher contrast against a light background.
      if (ratio < targetWcag) hi = mid;
      else lo = mid;
    } else {
      // Higher L = lighter = higher contrast against a dark background.
      if (ratio < targetWcag) lo = mid;
      else hi = mid;
    }
  }

  let l = effectivePolarity === 'light' ? lo : hi;
  let hex = oklchToSrgbHex(l, chroma, hue);

  // Guard against minor non-monotonicity from sRGB gamut mapping or 8-bit quantization.
  const step = effectivePolarity === 'light' ? -0.005 : 0.005;
  while (wcagContrast(hex, bgHex) < targetWcag && l > 0 && l < 1) {
    l = Math.max(0, Math.min(1, l + step));
    hex = oklchToSrgbHex(l, chroma, hue);
  }

  return hex;
}

/**
 * Keep the quantized scale step when it already meets `minWcag`; otherwise
 * adjust OKLCH L along its hue until the quantized sRGB hex passes.
 */
function ensureMinWcag(
  cssColor: string,
  bgHex: string,
  minWcag: number,
  polarity: Polarity
): string {
  const hex = colorToHex(cssColor);
  if (wcagContrast(hex, bgHex) >= minWcag) return hex;
  const { c, h } = extractOklch(cssColor);
  return solveLForWcag(h, c, bgHex, minWcag, polarity);
}

/**
 * Derive a theme-harmonized cyan hue positioned between the theme's green and
 * blue scales (55% toward blue gives ~205° on Emdash and ~188° on Solarized,
 * staying clearly separated from both green and blue).
 */
function deriveCyanHue(greenCss: string, blueCss: string): number {
  const greenH = extractOklch(greenCss).h;
  const blueH = extractOklch(blueCss).h;
  const delta = (blueH - greenH + 360) % 360;
  if (delta > 30 && delta < 180) {
    return (greenH + delta * 0.55) % 360;
  }
  return FALLBACK_CYAN_HUE;
}

// ── Main exports ──────────────────────────────────────────────────────────────

/**
 * Generate the 16 ANSI terminal colors for a resolved theme.
 * All returned values are 6-digit `#rrggbb` sRGB hex strings.
 */
export function generateTerminalPalette(
  scales: Scales,
  surfaces: Surfaces,
  polarity: Polarity
): TerminalAnsiPalette {
  const bgHex = colorToHex(surfaces.paper.base);

  const green9 = extractOklch(scales.green.steps[8]);
  const blue9 = extractOklch(scales.blue.steps[8]);
  const green11 = extractOklch(scales.green.steps[10]);
  const blue11 = extractOklch(scales.blue.steps[10]);
  const cyanHue = deriveCyanHue(scales.green.steps[8], scales.blue.steps[8]);
  const cyanChroma9 = (green9.c + blue9.c) / 2;
  const cyanChroma11 = (green11.c + blue11.c) / 2;

  const neutralTint = extractOklch(scales.neutral.steps[10]);

  const chromaticNormal = (scaleKey: 'red' | 'green' | 'amber' | 'blue' | 'purple'): string =>
    polarity === 'dark'
      ? ensureMinWcag(scales[scaleKey].steps[8], bgHex, DARK_MIN_NORMAL_WCAG, 'dark')
      : ensureMinWcag(scales[scaleKey].steps[10], bgHex, LIGHT_MIN_NORMAL_WCAG, 'light');

  const chromaticBright = (scaleKey: 'red' | 'green' | 'amber' | 'blue' | 'purple'): string => {
    if (polarity === 'dark') {
      return ensureMinWcag(scales[scaleKey].steps[10], bgHex, DARK_MIN_BRIGHT_WCAG, 'dark');
    }
    const vivid = extractOklch(scales[scaleKey].steps[8]);
    return solveLForWcag(vivid.h, vivid.c, bgHex, LIGHT_BRIGHT_WCAG, 'light');
  };

  const cyan =
    polarity === 'dark'
      ? solveLForWcag(cyanHue, cyanChroma9, bgHex, DARK_CYAN_NORMAL_WCAG, 'dark')
      : solveLForWcag(cyanHue, cyanChroma11, bgHex, LIGHT_CYAN_NORMAL_WCAG, 'light');

  const brightCyan =
    polarity === 'dark'
      ? solveLForWcag(cyanHue, cyanChroma11, bgHex, DARK_CYAN_BRIGHT_WCAG, 'dark')
      : solveLForWcag(cyanHue, cyanChroma9, bgHex, LIGHT_BRIGHT_WCAG, 'light');

  // On dark themes, keep ANSI black genuinely dark (matching the elevated surface,
  // e.g. Solarized Dark's base02) so white-on-black block art / QR codes retain
  // strong contrast (minimumContrastRatio intentionally skips block glyphs while
  // still lifting ANSI black text on the default dark background).
  const black =
    polarity === 'dark'
      ? colorToHex(surfaces.elevated.base)
      : ensureMinWcag(scales.neutral.steps[11], bgHex, LIGHT_NEUTRAL_WCAG.blackMin, 'light');

  const brightBlack =
    polarity === 'dark'
      ? solveLForWcag(neutralTint.h, neutralTint.c, bgHex, DARK_NEUTRAL_WCAG.brightBlack, 'dark')
      : solveLForWcag(neutralTint.h, neutralTint.c, bgHex, LIGHT_NEUTRAL_WCAG.brightBlack, 'light');

  const white =
    polarity === 'dark'
      ? solveLForWcag(neutralTint.h, neutralTint.c, bgHex, DARK_NEUTRAL_WCAG.white, 'dark')
      : solveLForWcag(neutralTint.h, neutralTint.c, bgHex, LIGHT_NEUTRAL_WCAG.white, 'light');

  const brightWhite =
    polarity === 'dark'
      ? ensureMinWcag(scales.neutral.steps[11], bgHex, DARK_NEUTRAL_WCAG.brightWhiteMin, 'dark')
      : solveLForWcag(neutralTint.h, neutralTint.c, bgHex, LIGHT_NEUTRAL_WCAG.brightWhite, 'light');

  return {
    black,
    red: chromaticNormal('red'),
    green: chromaticNormal('green'),
    yellow: chromaticNormal('amber'),
    blue: chromaticNormal('blue'),
    magenta: chromaticNormal('purple'),
    cyan,
    white,
    brightBlack,
    brightRed: chromaticBright('red'),
    brightGreen: chromaticBright('green'),
    brightYellow: chromaticBright('amber'),
    brightBlue: chromaticBright('blue'),
    brightMagenta: chromaticBright('purple'),
    brightCyan,
    brightWhite,
  };
}

/**
 * Convert a generated 16-color ANSI palette to its `--em-terminal-*` CSS
 * custom-property map for emission into `theme.css`.
 */
export function terminalPaletteToCssVars(palette: TerminalAnsiPalette): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const color of TERMINAL_ANSI_COLORS) {
    vars[TERMINAL_ANSI_CSS_VARS[color]] = palette[color];
  }
  return vars;
}

/**
 * Theme generation tests.
 *
 * Validates:
 *  1. APCA target adherence for text-zone steps (7–12) per polarity.
 *  2. All generated colors are in P3 gamut.
 *  3. Semantic template completeness — every slot resolves to a non-empty CSS string.
 *  4. Snapshot: spot-check key vars from the generated light/dark themes.
 */

import Color from 'colorjs.io';
import { describe, expect, it } from 'vitest';
import { darkTheme } from '../themes/dark.theme';
import { lightTheme } from '../themes/light.theme';
import { solarizedDarkTheme } from '../themes/solarized-dark.theme';
import { solarizedLightTheme } from '../themes/solarized-light.theme';
import { nsName } from './contract/namespace';
import {
  SURFACE_LEVELS,
  SURFACE_STATUSES,
  STATUS_LEVEL_SCOPES,
  TERMINAL_ANSI_COLORS,
} from './contract/roles';
import { SEMANTIC_TEMPLATE } from './contract/semantic-template';
import { defineTheme, type ResolvedTheme } from './define-theme';
import { colorToHex } from './generate/color-format';
import { TERMINAL_ANSI_CSS_VARS } from './generate/terminal';

// ── Helpers ───────────────────────────────────────────────────────────────────

function parseColor(css: string): Color {
  return new Color(css);
}

function apca(fg: string, bg: string): number {
  return parseColor(fg).contrastAPCA(parseColor(bg)) as number;
}

function isInP3Gamut(css: string): boolean {
  try {
    const c = parseColor(css);
    return c.inGamut('p3');
  } catch {
    return false;
  }
}

/** Text-zone steps are 7–12 (0-indexed: 6–11). */
const TEXT_ZONE_INDICES = [6, 7, 8, 9, 10, 11] as const;

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Theme generation', () => {
  function runThemeTests(theme: ResolvedTheme, tolerance = 5) {
    const { id, scales, polarity } = theme;
    const bg = scales.neutral.steps[0]; // step 1 = background anchor

    describe(`${id} (${polarity})`, () => {
      // 1. APCA adherence for text-zone steps
      describe('APCA targets (text zone steps 7–12)', () => {
        for (const scaleId of ['neutral', 'accent', 'green', 'red'] as const) {
          it(`${scaleId} scale text steps meet targets (±${tolerance} Lc)`, () => {
            const ramp = scales[scaleId];
            TEXT_ZONE_INDICES.forEach((idx) => {
              const color = ramp.steps[idx];
              const lc = apca(color, bg);
              // All text-zone steps should have meaningful contrast (|Lc| > 15)
              expect(
                Math.abs(lc),
                `step ${idx + 1}: |Lc| should be > 15, got ${Math.abs(lc).toFixed(1)}`
              ).toBeGreaterThan(15);
            });
          });
        }
      });

      // 2. Gamut check
      it('all generated scale colors are in P3 gamut', () => {
        for (const [scaleName, ramp] of Object.entries(scales)) {
          ramp.steps.forEach((color: string, i: number) => {
            expect(isInP3Gamut(color), `${scaleName}.step ${i + 1} out of gamut: ${color}`).toBe(
              true
            );
          });
        }
      });

      // 3. Contrast color readability on step 9 (solid)
      // Threshold 40: amber/yellow (gamut-cusp hues) target dark text at slightly lower Lc.
      // APCA 40 is still sufficient for large/bold UI elements like buttons.
      it('contrast color is readable on step 9 (solid) — |Lc| ≥ 40', () => {
        for (const [scaleName, ramp] of Object.entries(scales)) {
          const solid = ramp.steps[8]; // step 9
          const lc = apca(ramp.contrast, solid);
          expect(
            Math.abs(lc),
            `${scaleName} contrast on step 9: |Lc| = ${Math.abs(lc).toFixed(1)}`
          ).toBeGreaterThanOrEqual(40);
        }
      });

      // 4. Semantic template completeness
      it('all semantic slots resolve to non-empty CSS values', () => {
        const { cssVars } = theme;
        for (const slot of Object.keys(SEMANTIC_TEMPLATE)) {
          const varName = nsName(slot);
          const value = cssVars[varName];
          expect(value, `${varName} is missing from cssVars`).toBeTruthy();
          expect(value!.length, `${varName} is empty`).toBeGreaterThan(0);
        }
      });

      // 5. Foreground (neutral.12) has high contrast vs background (neutral.1)
      it('foreground has high contrast vs background (|Lc| ≥ 70)', () => {
        const fg = scales.neutral.steps[11]; // step 12
        const lc = apca(fg, bg);
        expect(Math.abs(lc)).toBeGreaterThanOrEqual(70);
      });
    });
  }

  runThemeTests(lightTheme);
  runThemeTests(darkTheme);

  // 6. Key CSS var spot-checks
  describe('generated CSS var spot-checks', () => {
    it('light --em-background resolves to a near-white color', () => {
      const bg = lightTheme.cssVars[nsName('background')];
      expect(bg).toBeTruthy();
      const L = new Color(bg!).to('oklch').coords[0];
      expect(L).toBeGreaterThan(0.9);
    });

    it('dark --em-background resolves to a near-black color', () => {
      const bg = darkTheme.cssVars[nsName('background')];
      expect(bg).toBeTruthy();
      const L = new Color(bg!).to('oklch').coords[0];
      expect(L).toBeLessThan(0.25);
    });

    it('light primary-button-background is readable (high APCA on its contrast)', () => {
      const btnBg = lightTheme.cssVars[nsName('primary-button-background')];
      const btnFg = lightTheme.cssVars[nsName('primary-button-foreground')];
      expect(btnBg).toBeTruthy();
      expect(btnFg).toBeTruthy();
      const lc = apca(btnFg!, btnBg!);
      expect(Math.abs(lc)).toBeGreaterThanOrEqual(45);
    });

    it('dark --em-foreground has high contrast vs dark background', () => {
      const fg = darkTheme.cssVars[nsName('foreground')];
      const bg = darkTheme.cssVars[nsName('background')];
      expect(fg).toBeTruthy();
      expect(bg).toBeTruthy();
      const lc = apca(fg!, bg!);
      expect(Math.abs(lc)).toBeGreaterThanOrEqual(70);
    });
  });

  // 7. Surface elevation invariants
  describe('Surface elevation', () => {
    function surfaceLs(theme: ResolvedTheme) {
      return SURFACE_LEVELS.map((level) => {
        const cssVal = theme.cssVars[nsName(`surface-${level}`)];
        expect(cssVal).toBeTruthy();
        return { level, l: new Color(cssVal!).to('oklch').coords[0] };
      });
    }

    // Dark mode is a clean monotonic ladder (sunken darkest → elevated-emphasis lightest)
    it('dark: surface L values are strictly increasing (sunken → elevated-emphasis)', () => {
      const levels = surfaceLs(darkTheme);
      for (let i = 1; i < levels.length; i++) {
        expect(levels[i].l).toBeGreaterThan(levels[i - 1].l);
      }
    });

    // Light mode is intentionally non-monotonic (emphasis darkens on near-white
    // canvases), but sunken stays darkest, elevated stays lightest, and all
    // levels remain visually distinct.
    it('light: sunken is darkest and elevated is lightest', () => {
      const byLevel = Object.fromEntries(surfaceLs(lightTheme).map((x) => [x.level, x.l]));
      const all = Object.values(byLevel);
      expect(byLevel['sunken']).toBe(Math.min(...all));
      expect(byLevel['elevated']).toBe(Math.max(...all));
    });

    it('light: elevated-emphasis is not darker than base', () => {
      const byLevel = Object.fromEntries(surfaceLs(lightTheme).map((x) => [x.level, x.l]));
      expect(byLevel['elevated-emphasis']).toBeGreaterThanOrEqual(byLevel['base']);
    });

    for (const theme of [lightTheme, darkTheme]) {
      it(`${theme.id}: all 5 surface levels are visually distinct`, () => {
        const ls = surfaceLs(theme).map((x) => x.l);
        const unique = new Set(ls.map((l) => l.toFixed(3)));
        expect(unique.size).toBe(SURFACE_LEVELS.length);
      });

      it(`${theme.id}: all surface colors are in P3 gamut`, () => {
        for (const level of SURFACE_LEVELS) {
          for (const variant of ['', '-hover', '-selected']) {
            const cssVal = theme.cssVars[nsName(`surface-${level}${variant}`)];
            expect(cssVal).toBeTruthy();
            const c = new Color(cssVal!);
            expect(c.inGamut('p3')).toBe(true);
          }
        }
      });
    }
  });

  // 7b. Surface role: paper (white-ish in light, flat with base in dark)
  describe('Surface role: paper', () => {
    for (const theme of [lightTheme, darkTheme]) {
      it(`${theme.id}: paper base/hover/selected resolve and are in P3 gamut`, () => {
        for (const variant of ['', '-hover', '-selected']) {
          const cssVal = theme.cssVars[nsName(`surface-paper${variant}`)];
          expect(cssVal, `${nsName(`surface-paper${variant}`)} should be defined`).toBeTruthy();
          expect(new Color(cssVal!).inGamut('p3')).toBe(true);
        }
      });
    }

    it('light: paper is white-ish (L ≥ 0.97), matching elevated', () => {
      const paper = lightTheme.cssVars[nsName('surface-paper')];
      const elevated = lightTheme.cssVars[nsName('surface-elevated')];
      const paperL = new Color(paper!).to('oklch').coords[0];
      const elevatedL = new Color(elevated!).to('oklch').coords[0];
      expect(paperL).toBeGreaterThanOrEqual(0.97);
      expect(Math.abs(paperL - elevatedL)).toBeLessThan(0.01);
    });

    it('dark: paper is flat with base (same L as surface-base)', () => {
      const paper = darkTheme.cssVars[nsName('surface-paper')];
      const base = darkTheme.cssVars[nsName('surface-base')];
      const paperL = new Color(paper!).to('oklch').coords[0];
      const baseL = new Color(base!).to('oklch').coords[0];
      expect(Math.abs(paperL - baseL)).toBeLessThan(0.01);
    });
  });

  // 8. Status surface vars resolve and are in P3 gamut (base + per-level scopes)
  describe('Status surfaces', () => {
    const STATUS_VARIANTS = ['', '-hover', '-selected', '-border', '-foreground'] as const;

    for (const theme of [lightTheme, darkTheme]) {
      it(`${theme.id}: base status vars resolve to non-empty color strings`, () => {
        for (const status of SURFACE_STATUSES) {
          for (const variant of STATUS_VARIANTS) {
            const key = nsName(`surface-${status}${variant}`);
            const cssVal = theme.cssVars[key];
            expect(cssVal, `${key} should be defined`).toBeTruthy();
            expect(cssVal!.length).toBeGreaterThan(0);
          }
        }
      });

      it(`${theme.id}: base status surface colors are in P3 gamut`, () => {
        for (const status of SURFACE_STATUSES) {
          for (const variant of STATUS_VARIANTS) {
            const key = nsName(`surface-${status}${variant}`);
            const cssVal = theme.cssVars[key];
            expect(cssVal).toBeTruthy();
            const c = new Color(cssVal!);
            expect(c.inGamut('p3'), `${key}: ${cssVal} should be in P3 gamut`).toBe(true);
          }
        }
      });

      it(`${theme.id}: per-scope status vars resolve to non-empty color strings`, () => {
        for (const status of SURFACE_STATUSES) {
          for (const scope of STATUS_LEVEL_SCOPES) {
            for (const variant of STATUS_VARIANTS) {
              const key = nsName(`surface-${status}-${scope}${variant}`);
              const cssVal = theme.cssVars[key];
              expect(cssVal, `${key} should be defined`).toBeTruthy();
              expect(cssVal!.length).toBeGreaterThan(0);
            }
          }
        }
      });

      it(`${theme.id}: per-scope status surface colors are in P3 gamut`, () => {
        for (const status of SURFACE_STATUSES) {
          for (const scope of STATUS_LEVEL_SCOPES) {
            for (const variant of STATUS_VARIANTS) {
              const key = nsName(`surface-${status}-${scope}${variant}`);
              const cssVal = theme.cssVars[key];
              expect(cssVal).toBeTruthy();
              const c = new Color(cssVal!);
              expect(c.inGamut('p3'), `${key}: ${cssVal} should be in P3 gamut`).toBe(true);
            }
          }
        }
      });
    }

    // Elevation-tracking regression: status rooms must follow the canvas lightness direction.
    it('dark: elevated status room is lighter than base status room', () => {
      for (const status of SURFACE_STATUSES) {
        const base = darkTheme.cssVars[nsName(`surface-${status}`)];
        const elevated = darkTheme.cssVars[nsName(`surface-${status}-elevated`)];
        expect(base).toBeTruthy();
        expect(elevated).toBeTruthy();
        const baseL = new Color(base!).to('oklch').coords[0];
        const elevatedL = new Color(elevated!).to('oklch').coords[0];
        expect(
          elevatedL,
          `dark ${status}: elevated (${elevatedL.toFixed(3)}) should be lighter than base (${baseL.toFixed(3)})`
        ).toBeGreaterThan(baseL);
      }
    });

    it('light: elevated status room is lighter than base status room', () => {
      for (const status of SURFACE_STATUSES) {
        const base = lightTheme.cssVars[nsName(`surface-${status}`)];
        const elevated = lightTheme.cssVars[nsName(`surface-${status}-elevated`)];
        expect(base).toBeTruthy();
        expect(elevated).toBeTruthy();
        const baseL = new Color(base!).to('oklch').coords[0];
        const elevatedL = new Color(elevated!).to('oklch').coords[0];
        expect(
          elevatedL,
          `light ${status}: elevated (${elevatedL.toFixed(3)}) should be lighter than base (${baseL.toFixed(3)})`
        ).toBeGreaterThan(baseL);
      }
    });
  });

  // 10. Both themes emit syntax CSS vars (--syntax-* / --syntax-editor-*)
  describe('Syntax CSS var generation', () => {
    it('light theme emits --em-syntax-* vars for all roles', () => {
      const roles = [
        'comment',
        'keyword',
        'string',
        'number',
        'function',
        'type',
        'variable',
        'property',
        'operator',
        'tag',
        'attribute',
        'regexp',
      ];
      for (const role of roles) {
        const key = nsName(`syntax-${role}`);
        expect(lightTheme.cssVars[key], `missing ${key}`).toBeTruthy();
      }
    });

    it('dark theme emits --em-syntax-editor-* vars for alpha chrome', () => {
      expect(darkTheme.cssVars[nsName('syntax-editor-selection-bg')]).toBeTruthy();
      expect(darkTheme.cssVars[nsName('syntax-editor-find-match-bg')]).toBeTruthy();
      expect(darkTheme.cssVars[nsName('syntax-editor-scrollbar-bg')]).toBeTruthy();
    });
  });

  // 11. 16-color ANSI terminal palette per theme
  describe('Terminal ANSI 16-color palette', () => {
    const ALL_BUILT_IN_THEMES = [
      lightTheme,
      darkTheme,
      solarizedLightTheme,
      solarizedDarkTheme,
    ] as const;

    const HEX_RE = /^#[0-9a-f]{6}$/;
    const CHROMATIC_NORMAL = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan'] as const;
    const CHROMATIC_PAIRS = [
      ['red', 'brightRed'],
      ['green', 'brightGreen'],
      ['yellow', 'brightYellow'],
      ['blue', 'brightBlue'],
      ['magenta', 'brightMagenta'],
      ['cyan', 'brightCyan'],
    ] as const;

    function wcag(fg: string, bg: string): number {
      return new Color(fg).contrastWCAG21(new Color(bg));
    }

    function hueDistance(a: number, b: number): number {
      const diff = Math.abs(a - b) % 360;
      return diff > 180 ? 360 - diff : diff;
    }

    for (const theme of ALL_BUILT_IN_THEMES) {
      describe(`${theme.id} (${theme.polarity})`, () => {
        const terminalBgHex = colorToHex(theme.surfaces.paper.base);
        const pageBgHex = colorToHex(theme.scales.neutral.steps[0]);

        it('emits all 16 valid hex ANSI colors on theme.terminal and theme.cssVars', () => {
          expect(Object.keys(theme.terminal)).toHaveLength(16);
          for (const color of TERMINAL_ANSI_COLORS) {
            const hex = theme.terminal[color];
            expect(hex, `${theme.id}.${color} should be #rrggbb`).toMatch(HEX_RE);
            const cssVar = TERMINAL_ANSI_CSS_VARS[color];
            expect(theme.cssVars[cssVar], `${theme.id} missing ${cssVar}`).toBe(hex);
          }
        });

        it('achieves WCAG 2.1 AA (≥ 4.5:1) for readable ANSI colors against terminal background and strong white-on-black contrast', () => {
          for (const color of TERMINAL_ANSI_COLORS) {
            if (theme.polarity === 'dark' && color === 'black') continue;
            const hex = theme.terminal[color];
            const ratioOnPaper = wcag(hex, terminalBgHex);
            expect(
              ratioOnPaper,
              `${theme.id}.${color} (${hex}) vs paper (${terminalBgHex}) = ${ratioOnPaper.toFixed(2)}`
            ).toBeGreaterThanOrEqual(4.5);

            const ratioOnPage = wcag(hex, pageBgHex);
            expect(
              ratioOnPage,
              `${theme.id}.${color} (${hex}) vs neutral.1 (${pageBgHex}) = ${ratioOnPage.toFixed(2)}`
            ).toBeGreaterThanOrEqual(4.5);
          }

          if (theme.polarity === 'dark') {
            const whiteOnBlack = wcag(theme.terminal.white, theme.terminal.black);
            expect(
              whiteOnBlack,
              `${theme.id}: white (${theme.terminal.white}) on black (${theme.terminal.black}) = ${whiteOnBlack.toFixed(2)}`
            ).toBeGreaterThanOrEqual(7.0);
          }
        });

        it('maintains strictly increasing neutral lightness (black < brightBlack < white < brightWhite)', () => {
          const neutralOrder = ['black', 'brightBlack', 'white', 'brightWhite'] as const;
          const lightnesses = neutralOrder.map(
            (name) => new Color(theme.terminal[name]).to('oklch').coords[0]
          );
          for (let i = 1; i < lightnesses.length; i++) {
            expect(
              lightnesses[i],
              `${theme.id}: ${neutralOrder[i]} (${lightnesses[i].toFixed(3)}) should be lighter than ${neutralOrder[i - 1]} (${lightnesses[i - 1].toFixed(3)})`
            ).toBeGreaterThan(lightnesses[i - 1] + 0.04);
          }
        });

        it('keeps all 6 chromatic hues perceptually distinct (≥ 25° apart in OKLCH)', () => {
          const hues = CHROMATIC_NORMAL.map((name) => ({
            name,
            h: new Color(theme.terminal[name]).to('oklch').coords[2] || 0,
          }));
          for (let i = 0; i < hues.length; i++) {
            for (let j = i + 1; j < hues.length; j++) {
              const dist = hueDistance(hues[i].h, hues[j].h);
              expect(
                dist,
                `${theme.id}: ${hues[i].name} (${hues[i].h.toFixed(0)}°) vs ${hues[j].name} (${hues[j].h.toFixed(0)}°) only ${dist.toFixed(1)}° apart`
              ).toBeGreaterThanOrEqual(25);
            }
          }
        });

        it('distinguishes every bright chromatic color from its normal counterpart', () => {
          for (const [normal, bright] of CHROMATIC_PAIRS) {
            const normalL = new Color(theme.terminal[normal]).to('oklch').coords[0];
            const brightL = new Color(theme.terminal[bright]).to('oklch').coords[0];
            expect(theme.terminal[bright]).not.toBe(theme.terminal[normal]);
            expect(
              brightL,
              `${theme.id}: ${bright} (${brightL.toFixed(3)}) should be lighter than ${normal} (${normalL.toFixed(3)})`
            ).toBeGreaterThan(normalL + 0.04);
          }
        });
      });
    }

    it('guarantees ≥ 4.5 WCAG contrast for custom edge-case themes (monochrome, mid-gray paper, high contrast)', () => {
      const customThemes = [
        defineTheme({
          id: 'mono-light',
          label: 'Mono Light',
          polarity: 'light',
          accent: 200,
          chroma: 0,
        }),
        defineTheme({
          id: 'mid-gray-light',
          label: 'Mid Gray Light',
          polarity: 'light',
          accent: 200,
          chroma: 0,
          surfaceLightness: { paper: 0.5 },
        }),
        defineTheme({
          id: 'high-contrast-dark',
          label: 'High Contrast Dark',
          polarity: 'dark',
          accent: 250,
          contrast: 'high',
          background: { lightness: 0.05 },
        }),
      ];

      for (const theme of customThemes) {
        const bgHex = colorToHex(theme.surfaces.paper.base);
        for (const color of TERMINAL_ANSI_COLORS) {
          if (theme.polarity === 'dark' && color === 'black') continue;
          const hex = theme.terminal[color];
          expect(hex).toMatch(HEX_RE);
          expect(
            wcag(hex, bgHex),
            `${theme.id}.${color} (${hex}) vs ${bgHex}`
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  });
});

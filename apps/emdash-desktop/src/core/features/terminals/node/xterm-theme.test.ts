import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TERMINAL_ANSI_COLORS, TERMINAL_ANSI_CSS_VARS } from '@emdash/theme';
import { THEME_MANIFEST } from '@emdash/theme/manifest';
import { describe, expect, it } from 'vitest';
import { XTERM_ANSI_CSS_VARS } from '@core/features/terminals/api/browser/pty/pty';

const REPO_ROOT = resolve(__dirname, '../../../../../../..');
const DESKTOP_INDEX_CSS = resolve(REPO_ROOT, 'apps/emdash-desktop/src/renderer/index.css');
const GENERATED_THEME_CSS = resolve(REPO_ROOT, 'packages/theme/src/__generated__/theme.css');

function extractSelectorBlock(css: string, selector: string): string {
  const marker = `${selector} {`;
  const start = css.indexOf(marker);
  expect(start, `Missing "${marker}" block`).toBeGreaterThan(-1);

  let depth = 0;
  for (let i = start + marker.length - 1; i < css.length; i++) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(start, i + 1);
    }
  }
  throw new Error(`Unterminated block for ${selector}`);
}

describe('xterm ANSI theme wiring', () => {
  it('maps every canonical @emdash/theme ANSI slot in XTERM_ANSI_CSS_VARS', () => {
    expect(Object.keys(XTERM_ANSI_CSS_VARS)).toEqual([...TERMINAL_ANSI_COLORS]);
    for (const color of TERMINAL_ANSI_COLORS) {
      const [xtermVar, themeVar] = XTERM_ANSI_CSS_VARS[color];
      const expectedThemeVar = TERMINAL_ANSI_CSS_VARS[color];
      expect(themeVar).toBe(expectedThemeVar);
      expect(xtermVar).toBe(expectedThemeVar.replace('--em-terminal-', '--xterm-'));
    }
  });

  it('binds all 16 --xterm-* ANSI vars to --em-terminal-* in .emlight and .emdark', () => {
    const indexCss = readFileSync(DESKTOP_INDEX_CSS, 'utf8');
    for (const selector of ['.emlight', '.emdark']) {
      const block = extractSelectorBlock(indexCss, selector);
      for (const color of TERMINAL_ANSI_COLORS) {
        const [xtermVar, themeVar] = XTERM_ANSI_CSS_VARS[color];
        expect(block, `${selector} missing ${xtermVar}`).toContain(
          `${xtermVar}: var(${themeVar});`
        );
      }
    }
  });

  it('emits all 16 --em-terminal-* hex vars in theme.css for every manifest theme', () => {
    const themeCss = readFileSync(GENERATED_THEME_CSS, 'utf8');
    for (const entry of THEME_MANIFEST) {
      const block = extractSelectorBlock(themeCss, entry.selector);
      for (const color of TERMINAL_ANSI_COLORS) {
        const themeVar = TERMINAL_ANSI_CSS_VARS[color];
        const re = new RegExp(`${themeVar}:\\s*#[0-9a-f]{6};`);
        expect(block, `${entry.selector} missing hex value for ${themeVar}`).toMatch(re);
      }
    }
  });
});

#!/usr/bin/env tsx
/**
 * codegen/run.ts — Theme code generation orchestrator.
 *
 * Imports all theme definitions, resolves them into CSS + TS artifacts,
 * and writes the output files.
 *
 * Emits:
 *   theme/__generated__/theme.css           — @layer tokens { :root defaults + per-.em<id> + .density-<id> vars }
 *   theme/__generated__/shiki-themes.gen.ts — single var-based Shiki theme (emSyntaxTheme)
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_DENSITIES } from '../../densities/registry';
import { darkTheme } from '../../themes/dark.theme';
import { lightTheme } from '../../themes/light.theme';
import { solarizedDarkTheme } from '../../themes/solarized-dark.theme';
import { solarizedLightTheme } from '../../themes/solarized-light.theme';
import type { ResolvedDensity } from '../define-density';
import type { ResolvedTheme } from '../define-theme';
import { emitShikiThemesTs } from './emit-shiki';
import { emitThemeCss } from './emit-theme-css';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Output directories — generated CSS lands in theme/__generated__/
const GENERATED_DIR = join(__dirname, '..', '..', '__generated__');

const ALL_THEMES: ResolvedTheme[] = [
  lightTheme,
  darkTheme,
  solarizedLightTheme,
  solarizedDarkTheme,
];

const DENSITIES: ResolvedDensity[] = [...ALL_DENSITIES];

function run(): void {
  console.log(
    `Building ${ALL_THEMES.length} theme(s): ${ALL_THEMES.map((t) => t.id).join(', ')}; ${DENSITIES.length} density mode(s): ${DENSITIES.map((d) => d.id).join(', ')}`
  );

  mkdirSync(GENERATED_DIR, { recursive: true });

  writeFileSync(join(GENERATED_DIR, 'theme.css'), emitThemeCss(ALL_THEMES, DENSITIES), 'utf8');
  console.log('✓ theme/__generated__/theme.css');

  writeFileSync(join(GENERATED_DIR, 'shiki-themes.gen.ts'), emitShikiThemesTs(), 'utf8');
  console.log('✓ theme/__generated__/shiki-themes.gen.ts');

  console.log('\nTheme build complete.');
}

run();

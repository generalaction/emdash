/**
 * Guard test: verify that recovery-critical source files do not acquire static
 * imports from heavyweight modules (database, gateway, SSH, ACP, updater, Wire).
 *
 * A static import from any of those modules means a load failure there will
 * also prevent the recovery window from opening — defeating its purpose.
 *
 * Dynamic imports (`await import(...)`) are intentionally NOT detected here
 * because they are evaluated lazily and their failures are caught by the
 * surrounding try/catch in recovery-window.ts.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Two levels up: recovery/ → host/ → main/
const SRC_MAIN = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function staticValueImports(filePath: string): string[] {
  const source = readFileSync(filePath, 'utf8');
  // Match `import Foo from '...'` and `import { ... } from '...'` but exclude
  // `import type` (type-only imports are erased and never affect the runtime graph).
  const pattern = /^(?:import|export)(?!\s+type[\s{])[^;]*?from\s+['"]([^'"]+)['"]/gm;
  const modules: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    modules.push(match[1]);
  }
  return modules;
}

// Any static import matching one of these patterns in a recovery file is a bug:
// it means a module-load failure in that package will prevent recovery.
const FORBIDDEN_PATTERNS: RegExp[] = [
  /^@main\/db/,
  /^@main\/gateway/,
  /^@main\/core\/acp/,
  /^@main\/core\/ssh/,
  /^@main\/core\/tasks/,
  /drizzle/,
  /electron-updater/,
  /@emdash\/wire/,
  /better-sqlite/,
  /node-pty/,
  // decefdff41: recovery statically imported the updater, so an updater load
  // failure kept the recovery window from opening.
  /^@main\/host\/updates/,
  /^@core\/features\/updates/,
];

// Two levels up from src/main: the app's src/ directory, for the @main/@core aliases.
const SRC = resolve(SRC_MAIN, '..');

/** Resolves an app-local specifier to a source file; packages and node builtins → null. */
function resolveLocal(fromFile: string, specifier: string): string | null {
  const base = specifier.startsWith('.')
    ? resolve(dirname(fromFile), specifier)
    : specifier.startsWith('@main/')
      ? join(SRC, 'main', specifier.slice('@main/'.length))
      : specifier.startsWith('@core/')
        ? join(SRC, 'core', specifier.slice('@core/'.length))
        : null;
  if (!base || base.includes('?')) return null;
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), base]) {
    if (candidate.endsWith('.ts') || candidate.endsWith('.tsx')) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** Every static value import reachable from `entry` through app-local modules. */
function transitiveStaticImports(entry: string): Array<{ from: string; specifier: string }> {
  const seen = new Set<string>();
  const found: Array<{ from: string; specifier: string }> = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of staticValueImports(file)) {
      found.push({ from: file.slice(SRC.length + 1), specifier });
      const next = resolveLocal(file, specifier);
      if (next) queue.push(next);
    }
  }
  return found;
}

const RECOVERY_FILES = [
  { label: 'bootstrap/core/recovery.ts', path: join(SRC_MAIN, 'bootstrap/core/recovery.ts') },
  {
    label: 'host/recovery/recovery-window.ts',
    path: join(SRC_MAIN, 'host/recovery/recovery-window.ts'),
  },
  {
    label: 'host/recovery/recovery-bootstrap.ts',
    path: join(SRC_MAIN, 'host/recovery/recovery-bootstrap.ts'),
  },
];

describe('recovery module import isolation', () => {
  for (const file of RECOVERY_FILES) {
    it(`${file.label} has no heavy static imports`, () => {
      const imports = staticValueImports(file.path);
      for (const imp of imports) {
        for (const pattern of FORBIDDEN_PATTERNS) {
          expect(imp, `forbidden import "${imp}" in ${file.label} matched ${pattern}`).not.toMatch(
            pattern
          );
        }
      }
    });
  }

  for (const file of RECOVERY_FILES) {
    it(`${file.label} reaches no heavy module through its static import graph`, () => {
      const offending = transitiveStaticImports(file.path).filter(({ specifier }) =>
        FORBIDDEN_PATTERNS.some((pattern) => pattern.test(specifier))
      );
      expect(offending).toEqual([]);
    });
  }
});

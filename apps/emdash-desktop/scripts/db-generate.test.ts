import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DB_GENERATE_TARGETS, followUpMessage, resolveDbGenerateTarget } from './db-generate.ts';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

describe('resolveDbGenerateTarget', () => {
  it.each(Object.entries(DB_GENERATE_TARGETS))(
    'maps the %s schema to a script and a migrations directory that exist',
    (schema, target) => {
      const packageJson = JSON.parse(
        readFileSync(path.join(repoRoot, target.packageDir, 'package.json'), 'utf8')
      ) as { scripts: Record<string, string> };

      expect(resolveDbGenerateTarget(schema)).toBe(target);
      expect(packageJson.scripts).toHaveProperty([target.runScript]);
      expect(existsSync(path.join(repoRoot, target.migrationsDir))).toBe(true);
    }
  );

  it('returns undefined for unknown schemas', () => {
    expect(resolveDbGenerateTarget('nope')).toBeUndefined();
  });
});

describe('followUpMessage', () => {
  it('tells app-schema authors to regenerate fixtures and run migration tests', () => {
    const message = followUpMessage('app');
    expect(message).toContain('pnpm run db:fixtures');
    expect(message).toContain('pnpm run test:migrations');
  });

  it('tells core-schema authors to run the core test suite', () => {
    const message = followUpMessage('conversations');
    expect(message).toContain('@emdash/core');
  });
});

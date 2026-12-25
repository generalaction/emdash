import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isProductionUserDataDir, resolveDbResetTargets, runDbReset } from './db-reset.ts';

describe('resolveDbResetTargets', () => {
  it('targets the EMDASH_DB_FILE family when the override is set', () => {
    const targets = resolveDbResetTargets({
      dbFile: '/tmp/scratch.db',
      platform: 'darwin',
      home: '/Users/dev',
    });

    expect(targets).toContain('/tmp/scratch.db');
    expect(targets).toContain('/tmp/scratch-file-search.db');
    expect(targets).toContain('/tmp/scratch-editor-buffers.db');
    expect(targets).toContain('/tmp/scratch-automations.db');
    expect(targets).toContain('/tmp/scratch-operations.db');
    // Every database file brings its SQLite sidecars along.
    expect(targets).toContain('/tmp/scratch.db-wal');
    expect(targets).toContain('/tmp/scratch.db-shm');
    expect(targets).toContain('/tmp/scratch-file-search.db-wal');
    // The default dev databases are left alone when the override is set.
    expect(targets.some((t) => t.includes('emdash-dev'))).toBe(false);
  });

  it('derives sibling names for override paths without a .db extension', () => {
    const targets = resolveDbResetTargets({
      dbFile: '/tmp/scratch',
      platform: 'linux',
      home: '/home/dev',
    });

    expect(targets).toContain('/tmp/scratch');
    expect(targets).toContain('/tmp/scratch-file-search.db');
  });

  it('targets the default dev databases in the macOS userData dir', () => {
    const targets = resolveDbResetTargets({
      dbFile: undefined,
      platform: 'darwin',
      home: '/Users/dev',
    });

    const dir = '/Users/dev/Library/Application Support/emdash-dev';
    expect(targets).toContain(`${dir}/emdash4.db`);
    expect(targets).toContain(`${dir}/emdash4-file-search.db`);
    expect(targets).toContain(`${dir}/emdash4-automations.db`);
    expect(targets).toContain(`${dir}/emdash4-operations.db`);
    expect(targets).toContain(`${dir}/emdash3.db`);
    expect(targets).toContain(`${dir}/emdash4.db-wal`);
    expect(targets).toContain(`${dir}/emdash4.db-shm`);
  });

  it('targets the default dev databases in the Linux config dir', () => {
    const targets = resolveDbResetTargets({
      dbFile: undefined,
      platform: 'linux',
      home: '/home/dev',
    });

    expect(targets).toContain('/home/dev/.config/emdash-dev/emdash4.db');
    expect(targets).toContain('/home/dev/.config/emdash-dev/emdash4-editor-buffers.db');
    expect(targets).toContain('/home/dev/.config/emdash-dev/conversations.db-wal');
    expect(targets).toContain('/home/dev/.config/emdash-dev/mementos.db');
    expect(targets).toContain('/home/dev/.config/emdash-dev/pull-requests.db-shm');
    expect(targets).toContain('/home/dev/.config/emdash-dev/workspace-registry.db');
  });

  it('honours XDG_CONFIG_HOME', () => {
    const targets = resolveDbResetTargets({
      dbFile: undefined,
      platform: 'linux',
      home: '/home/dev',
      xdgConfigHome: '/x',
    });

    expect(targets[0]).toBe('/x/emdash-dev/emdash3.db');
  });

  it('honours EMDASH_USER_DATA_DIR', () => {
    const targets = resolveDbResetTargets({
      dbFile: undefined,
      platform: 'linux',
      home: '/home/dev',
      userDataDir: '/custom',
    });

    expect(targets[0]).toBe('/custom/emdash3.db');
  });

  it('recognizes production profiles and allows an explicit force', () => {
    const options = { dbFile: undefined, platform: 'linux' as const, home: '/home/dev' };
    expect(isProductionUserDataDir(options, '/home/dev/.config/emdash')).toBe(true);
    expect(() => runDbReset({ ...options, isProduction: true })).toThrow('production profile');
  });

  it('recognizes the macOS production profile with its real casing', () => {
    expect(
      isProductionUserDataDir(
        { dbFile: undefined, platform: 'darwin', home: '/Users/dev' },
        '/Users/dev/Library/Application Support/Emdash'
      )
    ).toBe(true);
  });

  it.each(['Emdash', 'EMDASH', 'emdash-canary', 'EMDASH-CANARY'])(
    'rejects a production directory named %s in any case',
    (name) => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-case-'));
      const dir = path.join(home, name);
      mkdirSync(dir);
      try {
        expect(() =>
          runDbReset({
            dbFile: undefined,
            platform: 'linux',
            home,
            userDataDir: dir,
          })
        ).toThrow('production profile');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  );

  it('rejects an EMDASH_USER_DATA_DIR alias to the production profile', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-'));
    const production = path.join(home, '.config', 'emdash');
    const alias = path.join(home, 'alias');
    mkdirSync(path.dirname(production), { recursive: true });
    mkdirSync(production);
    symlinkSync(production, alias, 'dir');
    try {
      const options = {
        dbFile: undefined,
        platform: 'linux' as const,
        home,
        xdgConfigHome: path.join(home, 'different-config'),
        userDataDir: alias,
      };
      expect(readlinkSync(alias)).toBe(production);
      expect(() => runDbReset(options)).toThrow('production profile');
      expect(() => runDbReset({ ...options, userDataDir: production })).toThrow(
        'production profile'
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('checks the OS account home even when HOME points elsewhere', () => {
    const userInfoHome = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-real-home-'));
    const overriddenHome = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-env-home-'));
    const production = path.join(userInfoHome, '.config', 'Emdash');
    const alias = path.join(overriddenHome, '.config', 'emdash-dev');
    mkdirSync(production, { recursive: true });
    mkdirSync(path.dirname(alias), { recursive: true });
    symlinkSync(production, alias, 'dir');
    try {
      expect(() =>
        runDbReset({
          dbFile: undefined,
          platform: 'linux',
          home: overriddenHome,
          userInfoHome,
          userDataDir: alias,
        })
      ).toThrow('production profile');
    } finally {
      rmSync(userInfoHome, { recursive: true, force: true });
      rmSync(overriddenHome, { recursive: true, force: true });
    }
  });

  it('rejects a database override whose file is hard-linked to production', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-link-'));
    const production = path.join(home, '.config', 'emdash');
    const overrideDir = path.join(home, 'scratch');
    const productionDb = path.join(production, 'emdash4.db');
    const overrideDb = path.join(overrideDir, 'copy.db');
    mkdirSync(production, { recursive: true });
    mkdirSync(overrideDir);
    writeFileSync(productionDb, 'production');
    linkSync(productionDb, overrideDb);
    try {
      expect(() => runDbReset({ dbFile: overrideDb, platform: 'linux', home })).toThrow(
        'production profile'
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects an override pointing at the real target of a production database symlink', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-symlink-'));
    const production = path.join(home, '.config', 'emdash');
    const realDb = path.join(home, 'outside.db');
    const productionDb = path.join(production, 'emdash4.db');
    mkdirSync(production, { recursive: true });
    writeFileSync(realDb, 'production');
    symlinkSync(realDb, productionDb);
    try {
      expect(() => runDbReset({ dbFile: realDb, platform: 'linux', home })).toThrow(
        'production profile'
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('checks the default profile when a custom user data directory is selected', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-default-'));
    const production = path.join(home, '.config', 'emdash');
    const custom = path.join(home, 'custom', 'emdash-dev');
    mkdirSync(production, { recursive: true });
    mkdirSync(path.dirname(custom), { recursive: true });
    symlinkSync(production, custom, 'dir');
    try {
      expect(() =>
        runDbReset({
          dbFile: undefined,
          platform: 'linux',
          home,
          userInfoHome: home,
          userDataDir: custom,
        })
      ).toThrow('production profile');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('allows --force to override a production-profile refusal', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-force-'));
    const production = path.join(home, '.config', 'emdash');
    const database = path.join(production, 'emdash4.db');
    mkdirSync(production, { recursive: true });
    writeFileSync(database, 'production');
    try {
      expect(() =>
        runDbReset({ dbFile: database, platform: 'linux', home, force: true })
      ).not.toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('targets the default dev databases under APPDATA on Windows', () => {
    const targets = resolveDbResetTargets({
      dbFile: undefined,
      platform: 'win32',
      home: 'C:\\Users\\dev',
      appData: 'C:\\Users\\dev\\AppData\\Roaming',
    });

    expect(targets.some((t) => t.includes('emdash-dev') && t.endsWith('emdash4.db'))).toBe(true);
  });
});

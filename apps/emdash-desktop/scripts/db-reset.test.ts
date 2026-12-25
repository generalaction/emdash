import { spawnSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { isProductionUserDataDir, main, resolveDbResetTargets, runDbReset } from './db-reset.ts';

const platform = process.platform;

function productionDir(home: string, name = 'emdash'): string {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', name);
  if (platform === 'win32') return path.join(home, 'AppData', 'Roaming', name);
  return path.join(home, '.config', name);
}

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
    const home =
      platform === 'win32' ? 'C:\\Users\\dev' : platform === 'darwin' ? '/Users/dev' : '/home/dev';
    const options = { dbFile: undefined, platform, home };
    expect(isProductionUserDataDir(options, productionDir(home))).toBe(true);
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
            platform,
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
    const production = productionDir(home);
    const alias = path.join(home, 'alias');
    mkdirSync(path.dirname(production), { recursive: true });
    mkdirSync(production);
    symlinkSync(production, alias, 'dir');
    try {
      const options = {
        dbFile: undefined,
        platform,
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
    const production = productionDir(userInfoHome, 'Emdash');
    const alias = path.join(overriddenHome, '.config', 'emdash-dev');
    mkdirSync(production, { recursive: true });
    mkdirSync(path.dirname(alias), { recursive: true });
    symlinkSync(production, alias, 'dir');
    try {
      expect(() =>
        runDbReset({
          dbFile: undefined,
          platform,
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
    const production = productionDir(home);
    const overrideDir = path.join(home, 'scratch');
    const productionDb = path.join(production, 'emdash4.db');
    const overrideDb = path.join(overrideDir, 'copy.db');
    mkdirSync(production, { recursive: true });
    mkdirSync(overrideDir);
    writeFileSync(productionDb, 'production');
    linkSync(productionDb, overrideDb);
    try {
      expect(() => runDbReset({ dbFile: overrideDb, platform, home })).toThrow(
        'production profile'
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('allows a database inside a clone whose directory is named emdash', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'db-reset-clone-'));
    const clone = path.join(home, 'emdash', 'checkout');
    const database = path.join(clone, 'scratch.db');
    mkdirSync(clone, { recursive: true });
    writeFileSync(database, 'development');
    try {
      expect(() => runDbReset({ dbFile: database, platform, home })).not.toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses a profile directory named emdash', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'db-reset-profile-'));
    const profile = path.join(home, 'emdash');
    mkdirSync(profile);
    try {
      expect(() => runDbReset({ dbFile: undefined, platform, home, userDataDir: profile })).toThrow(
        'production profile'
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects an override pointing at the real target of a production database symlink', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-symlink-'));
    const production = productionDir(home);
    const realDb = path.join(home, 'outside.db');
    const productionDb = path.join(production, 'emdash4.db');
    mkdirSync(production, { recursive: true });
    writeFileSync(realDb, 'production');
    symlinkSync(realDb, productionDb);
    try {
      expect(() => runDbReset({ dbFile: realDb, platform, home })).toThrow('production profile');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('checks the default profile when a custom user data directory is selected', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-default-'));
    const production = productionDir(home);
    const custom = path.join(home, 'custom', 'emdash-dev');
    mkdirSync(production, { recursive: true });
    mkdirSync(path.dirname(custom), { recursive: true });
    symlinkSync(production, custom, 'dir');
    try {
      expect(() =>
        runDbReset({
          dbFile: undefined,
          platform,
          home,
          userInfoHome: home,
          userDataDir: custom,
        })
      ).toThrow('production profile');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('checks linked production files in a custom user data directory', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-linked-dir-'));
    const production = productionDir(home);
    const custom = path.join(home, 'custom', 'emdash-dev');
    const customDb = path.join(custom, 'emdash4.db');
    const productionDb = path.join(production, 'emdash4.db');
    mkdirSync(custom, { recursive: true });
    mkdirSync(production, { recursive: true });
    writeFileSync(customDb, 'production');
    symlinkSync(customDb, productionDb);
    try {
      expect(() => runDbReset({ dbFile: undefined, platform, home, userDataDir: custom })).toThrow(
        'production profile'
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('checks linked production conversations when EMDASH_DB_FILE uses its real path', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-linked-conversations-'));
    const production = productionDir(home);
    const realDb = path.join(home, 'outside-conversations.db');
    const productionDb = path.join(production, 'conversations.db');
    mkdirSync(production, { recursive: true });
    writeFileSync(realDb, 'production');
    symlinkSync(realDb, productionDb);
    try {
      expect(() => runDbReset({ dbFile: realDb, platform, home })).toThrow('production profile');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses the CLI in one line without deleting anything', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-cli-refuse-'));
    const profile = productionDir(home);
    const database = path.join(profile, 'emdash4.db');
    mkdirSync(profile, { recursive: true });
    writeFileSync(database, 'production');
    const env = { ...process.env, HOME: home, EMDASH_USER_DATA_DIR: profile };
    delete env.EMDASH_DB_FILE;
    try {
      const scriptPath = fileURLToPath(new URL('./db-reset.ts', import.meta.url));
      const result = spawnSync(process.execPath, ['--import', 'tsx', scriptPath], {
        cwd: path.dirname(fileURLToPath(import.meta.url)),
        env,
        encoding: 'utf8',
      });
      expect(result.status).toBe(1);
      expect(result.stderr.trim().split(/\r?\n/)).toHaveLength(1);
      expect(result.stderr).toContain('db:reset: Refusing to reset the production profile');
      expect(() => statSync(database)).not.toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('deletes every existing target for an allowed reset', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-cli-allow-'));
    const userDataDir = path.join(home, 'emdash-dev');
    const database = path.join(userDataDir, 'emdash4.db');
    const sidecar = `${database}-wal`;
    mkdirSync(userDataDir, { recursive: true });
    writeFileSync(database, 'development');
    writeFileSync(sidecar, 'development');
    try {
      runDbReset({ dbFile: undefined, platform, home, userDataDir });
      expect(() => statSync(database)).toThrow();
      expect(() => statSync(sidecar)).toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('prints one line when the account has no system user entry', () => {
    const previousExitCode = process.exitCode;
    const userInfo = vi.spyOn(os, 'userInfo').mockImplementation(() => {
      throw new Error('no system user entry');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
    try {
      main();
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledOnce();
      expect(String(error.mock.calls[0]?.[0])).toBe('db:reset: no system user entry');
    } finally {
      userInfo.mockRestore();
      error.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it('allows --force to override a production-profile refusal', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-force-'));
    const production = productionDir(home);
    const database = path.join(production, 'emdash4.db');
    mkdirSync(production, { recursive: true });
    writeFileSync(database, 'production');
    try {
      expect(() => runDbReset({ dbFile: database, platform, home, force: true })).not.toThrow();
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

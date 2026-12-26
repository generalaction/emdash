import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs, {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { isProductionUserDataDir, main, resolveDbResetTargets, runDbReset } from './db-reset.ts';

const platform = process.platform;
const scriptPath = fileURLToPath(new URL('./db-reset.ts', import.meta.url));
// Each CLI test starts a Node process that loads tsx, which is slow on a busy Windows runner.
const CLI_TIMEOUT_MS = 60_000;

type DirectoryLinkType = 'dir' | 'junction';

/**
 * Windows has two kinds of directory link: junctions, which any account can create, and
 * directory symlinks, which (like file symlinks) need Developer Mode or an elevated shell.
 */
const DIRECTORY_LINK_TYPES: DirectoryLinkType[] =
  platform === 'win32' ? ['junction', 'dir'] : ['dir'];
const DEFAULT_DIRECTORY_LINK_TYPE: DirectoryLinkType = platform === 'win32' ? 'junction' : 'dir';

function productionDir(home: string, name = 'emdash'): string {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', name);
  if (platform === 'win32') return path.join(home, 'AppData', 'Roaming', name);
  return path.join(home, '.config', name);
}

function linkDirectory(
  target: string,
  link: string,
  type: DirectoryLinkType = DEFAULT_DIRECTORY_LINK_TYPE
): void {
  symlinkSync(target, link, type);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(realpathSync.native(link)).toBe(realpathSync.native(target));
}

/**
 * Environment for a CLI run whose every home and config lookup lands in `home`. Windows reads
 * the home from USERPROFILE and ignores HOME, so both are set. The developer's own
 * EMDASH_DB_FILE and EMDASH_USER_DATA_DIR are dropped so a test can never reach real data.
 */
function cliEnv(home: string, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const sandbox: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    ...overrides,
  };
  const replaced = new Set(
    [...Object.keys(sandbox), 'EMDASH_DB_FILE', 'EMDASH_USER_DATA_DIR'].map((key) =>
      key.toUpperCase()
    )
  );
  const inherited = Object.entries(process.env).filter(([key]) => !replaced.has(key.toUpperCase()));
  return { ...Object.fromEntries(inherited), ...sandbox };
}

function runCli(
  env: NodeJS.ProcessEnv,
  args: string[] = [],
  entry = scriptPath
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], {
    cwd: path.dirname(scriptPath),
    env,
    encoding: 'utf8',
  });
}

function expectCliRefusal(result: SpawnSyncReturns<string>): void {
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim().split(/\r?\n/)).toHaveLength(1);
  expect(result.stderr).toContain('db:reset: Refusing to reset the production profile');
}

function expectCliReset(result: SpawnSyncReturns<string>, scope: string): void {
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
  expect(result.stdout).toContain(`db:reset: removed the ${scope} (`);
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

  it.each(DIRECTORY_LINK_TYPES)(
    'rejects an EMDASH_USER_DATA_DIR %s link to the production profile',
    (linkType) => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-'));
      const production = productionDir(home);
      const productionDb = path.join(production, 'emdash4.db');
      const alias = path.join(home, 'alias');
      mkdirSync(production, { recursive: true });
      writeFileSync(productionDb, 'production');
      try {
        linkDirectory(production, alias, linkType);
        const options = {
          dbFile: undefined,
          platform,
          home,
          xdgConfigHome: path.join(home, 'different-config'),
          userDataDir: alias,
        };
        expect(() => runDbReset(options)).toThrow('production profile');
        expect(() => runDbReset({ ...options, userDataDir: production })).toThrow(
          'production profile'
        );
        expect(readFileSync(productionDb, 'utf8')).toBe('production');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  );

  it.each(DIRECTORY_LINK_TYPES)(
    'rejects an EMDASH_DB_FILE reached through a %s link to the production profile',
    (linkType) => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-db-alias-'));
      const production = productionDir(home, 'emdash-canary');
      const productionDb = path.join(production, 'emdash4.db');
      const alias = path.join(home, 'scratch');
      mkdirSync(production, { recursive: true });
      writeFileSync(productionDb, 'production');
      try {
        linkDirectory(production, alias, linkType);
        expect(() =>
          runDbReset({ dbFile: path.join(alias, 'emdash4.db'), platform, home })
        ).toThrow('production profile');
        expect(readFileSync(productionDb, 'utf8')).toBe('production');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  );

  it('checks the OS account home even when HOME points elsewhere', () => {
    const userInfoHome = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-real-home-'));
    const overriddenHome = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-env-home-'));
    const production = productionDir(userInfoHome, 'Emdash');
    const alias = path.join(overriddenHome, '.config', 'emdash-dev');
    mkdirSync(production, { recursive: true });
    mkdirSync(path.dirname(alias), { recursive: true });
    try {
      linkDirectory(production, alias);
      const options = { dbFile: undefined, platform, home: overriddenHome, userDataDir: alias };
      expect(() => runDbReset({ ...options, userInfoHome })).toThrow('production profile');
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
      expect(readFileSync(productionDb, 'utf8')).toBe('production');
      expect(readFileSync(overrideDb, 'utf8')).toBe('production');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('tells apart files whose identifiers differ only beyond Number precision', () => {
    // Two live NTFS files had these identifiers; as Numbers both round to ...036.
    const productionIno = 9007199255295035n;
    const scratchIno = 9007199255295036n;
    expect(Number(productionIno)).toBe(Number(scratchIno));

    const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-identity-'));
    const productionDb = path.join(productionDir(home), 'emdash4.db');
    const scratchDb = path.join(home, 'scratch', 'dev.db');
    mkdirSync(path.dirname(productionDb), { recursive: true });
    mkdirSync(path.dirname(scratchDb));
    writeFileSync(productionDb, 'production');
    writeFileSync(scratchDb, 'development');

    const identifiers = new Map([
      [productionDb, productionIno],
      [scratchDb, scratchIno],
    ]);
    const realStatSync = fs.statSync;
    const reportIdentifier = (file: fs.PathLike, options?: fs.StatSyncOptions) => {
      const info = realStatSync(file, options);
      const identifier = identifiers.get(String(file));
      if (info && identifier !== undefined) {
        Object.assign(info, {
          ino: typeof info.ino === 'bigint' ? identifier : Number(identifier),
        });
      }
      return info;
    };
    const stat = vi
      .spyOn(fs, 'statSync')
      .mockImplementation(reportIdentifier as typeof fs.statSync);
    // Named imports of a Node built-in only see the spy once the ESM bindings are refreshed.
    syncBuiltinESMExports();
    try {
      expect(() => runDbReset({ dbFile: scratchDb, platform, home })).not.toThrow();
      expect(existsSync(scratchDb)).toBe(false);
      expect(readFileSync(productionDb, 'utf8')).toBe('production');
    } finally {
      stat.mockRestore();
      syncBuiltinESMExports();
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
    try {
      linkDirectory(production, custom);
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

  it(
    'refuses the CLI in one line without deleting anything',
    () => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-cli-refuse-'));
      const profile = productionDir(home);
      const database = path.join(profile, 'emdash4.db');
      mkdirSync(profile, { recursive: true });
      writeFileSync(database, 'production');
      writeFileSync(`${database}-wal`, 'production');
      try {
        expectCliRefusal(runCli(cliEnv(home, { EMDASH_USER_DATA_DIR: profile })));
        expect(readFileSync(database, 'utf8')).toBe('production');
        expect(readFileSync(`${database}-wal`, 'utf8')).toBe('production');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    CLI_TIMEOUT_MS
  );

  it.each(DIRECTORY_LINK_TYPES)(
    'refuses the CLI for a %s link to the production profile',
    (linkType) => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-cli-link-'));
      const profile = productionDir(home);
      const database = path.join(profile, 'emdash4.db');
      const alias = path.join(home, 'emdash-dev');
      mkdirSync(profile, { recursive: true });
      writeFileSync(database, 'production');
      try {
        linkDirectory(profile, alias, linkType);
        expectCliRefusal(runCli(cliEnv(home, { EMDASH_USER_DATA_DIR: alias })));
        expectCliRefusal(runCli(cliEnv(home, { EMDASH_DB_FILE: path.join(alias, 'emdash4.db') })));
        expect(readFileSync(database, 'utf8')).toBe('production');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    CLI_TIMEOUT_MS
  );

  it(
    'refuses the CLI for a database hard-linked to production',
    () => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-cli-hardlink-'));
      const profile = productionDir(home);
      const database = path.join(profile, 'emdash4.db');
      const override = path.join(home, 'scratch', 'copy.db');
      mkdirSync(profile, { recursive: true });
      mkdirSync(path.dirname(override));
      writeFileSync(database, 'production');
      linkSync(database, override);
      try {
        expectCliRefusal(runCli(cliEnv(home, { EMDASH_DB_FILE: override })));
        expect(readFileSync(database, 'utf8')).toBe('production');
        expect(readFileSync(override, 'utf8')).toBe('production');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    CLI_TIMEOUT_MS
  );

  it(
    'resets the default dev profile from the CLI and leaves other files alone',
    () => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-cli-default-'));
      const userDataDir = productionDir(home, 'emdash-dev');
      const database = path.join(userDataDir, 'emdash4.db');
      const unrelated = path.join(userDataDir, 'settings.json');
      mkdirSync(userDataDir, { recursive: true });
      for (const file of [database, `${database}-wal`, `${database}-shm`]) {
        writeFileSync(file, 'development');
      }
      writeFileSync(unrelated, 'keep');
      try {
        expectCliReset(runCli(cliEnv(home)), `userData directory ${userDataDir}`);
        expect(existsSync(database)).toBe(false);
        expect(existsSync(`${database}-wal`)).toBe(false);
        expect(existsSync(`${database}-shm`)).toBe(false);
        expect(readFileSync(unrelated, 'utf8')).toBe('keep');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    CLI_TIMEOUT_MS
  );

  it(
    'resets the EMDASH_DB_FILE family and its sidecars from the CLI',
    () => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-cli-family-'));
      const database = path.join(home, 'scratch', 'dev.db');
      const sibling = path.join(home, 'scratch', 'dev-file-search.db');
      const unrelated = path.join(home, 'scratch', 'dev-notes.db');
      const family = [database, `${database}-wal`, `${database}-shm`, sibling, `${sibling}-wal`];
      mkdirSync(path.dirname(database));
      for (const file of family) writeFileSync(file, 'development');
      writeFileSync(unrelated, 'keep');
      try {
        expectCliReset(
          runCli(cliEnv(home, { EMDASH_DB_FILE: database })),
          `EMDASH_DB_FILE family at ${database}`
        );
        for (const file of family) expect(existsSync(file)).toBe(false);
        expect(readFileSync(unrelated, 'utf8')).toBe('keep');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    CLI_TIMEOUT_MS
  );

  it(
    'lets the CLI --force flag override a production-profile refusal',
    () => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-cli-force-'));
      const profile = productionDir(home);
      const database = path.join(profile, 'emdash4.db');
      mkdirSync(profile, { recursive: true });
      writeFileSync(database, 'production');
      try {
        const env = cliEnv(home, { EMDASH_USER_DATA_DIR: profile });
        expectCliRefusal(runCli(env));
        expect(existsSync(database)).toBe(true);
        expectCliReset(runCli(env, ['--force']), `userData directory ${profile}`);
        expect(existsSync(database)).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    CLI_TIMEOUT_MS
  );

  it(
    'runs the CLI when the script is started through a directory link',
    () => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'emdash-db-reset-cli-entry-'));
      const userDataDir = path.join(home, 'emdash-dev');
      const database = path.join(userDataDir, 'emdash4.db');
      const scriptsLink = path.join(home, 'scripts');
      mkdirSync(userDataDir);
      writeFileSync(database, 'development');
      try {
        linkDirectory(path.dirname(scriptPath), scriptsLink);
        const entry = path.join(scriptsLink, path.basename(scriptPath));
        expectCliReset(
          runCli(cliEnv(home, { EMDASH_USER_DATA_DIR: userDataDir }), [], entry),
          `userData directory ${userDataDir}`
        );
        expect(existsSync(database)).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    CLI_TIMEOUT_MS
  );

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
      appData: 'D:\\Profiles\\dev\\Roaming',
    });

    const dir = 'D:\\Profiles\\dev\\Roaming\\emdash-dev';
    expect(targets[0]).toBe(`${dir}\\emdash3.db`);
    expect(targets).toContain(`${dir}\\emdash4.db`);
    expect(targets).toContain(`${dir}\\emdash4.db-wal`);
    expect(targets).toContain(`${dir}\\emdash4-editor-buffers.db-shm`);
    expect(targets).toContain(`${dir}\\workspace-registry.db`);
    expect(targets).toHaveLength(30);
    expect(targets.every((target) => target.startsWith(`${dir}\\`))).toBe(true);
    expect(targets.some((target) => target.includes('/'))).toBe(false);
  });

  it('falls back to the Windows home when APPDATA is not set', () => {
    const targets = resolveDbResetTargets({
      dbFile: undefined,
      platform: 'win32',
      home: 'C:\\Users\\dev',
    });

    expect(targets[0]).toBe('C:\\Users\\dev\\AppData\\Roaming\\emdash-dev\\emdash3.db');
    expect(targets.some((target) => target.includes('/'))).toBe(false);
  });

  it('honours EMDASH_USER_DATA_DIR on Windows', () => {
    const targets = resolveDbResetTargets({
      dbFile: undefined,
      platform: 'win32',
      home: 'C:\\Users\\dev',
      appData: 'C:\\Users\\dev\\AppData\\Roaming',
      userDataDir: 'D:\\custom',
    });

    expect(targets[0]).toBe('D:\\custom\\emdash3.db');
    expect(targets.every((target) => target.startsWith('D:\\custom\\'))).toBe(true);
  });

  it('targets the EMDASH_DB_FILE family with Windows separators', () => {
    const targets = resolveDbResetTargets({
      dbFile: 'C:\\scratch\\dev.db',
      platform: 'win32',
      home: 'C:\\Users\\dev',
    });

    expect(targets).toEqual([
      'C:\\scratch\\dev.db',
      'C:\\scratch\\dev.db-wal',
      'C:\\scratch\\dev.db-shm',
      'C:\\scratch\\dev-file-search.db',
      'C:\\scratch\\dev-file-search.db-wal',
      'C:\\scratch\\dev-file-search.db-shm',
      'C:\\scratch\\dev-automations.db',
      'C:\\scratch\\dev-automations.db-wal',
      'C:\\scratch\\dev-automations.db-shm',
      'C:\\scratch\\dev-operations.db',
      'C:\\scratch\\dev-operations.db-wal',
      'C:\\scratch\\dev-operations.db-shm',
      'C:\\scratch\\dev-editor-buffers.db',
      'C:\\scratch\\dev-editor-buffers.db-wal',
      'C:\\scratch\\dev-editor-buffers.db-shm',
    ]);
  });

  it('derives Windows sibling names for forward-slash and extensionless overrides', () => {
    const options = { platform: 'win32' as const, home: 'C:\\Users\\dev' };

    const forwardSlashes = resolveDbResetTargets({ ...options, dbFile: 'C:/scratch/dev.db' });
    expect(forwardSlashes[0]).toBe('C:/scratch/dev.db');
    expect(forwardSlashes).toContain('C:\\scratch\\dev-file-search.db');
    expect(forwardSlashes).toContain('C:\\scratch\\dev-editor-buffers.db-shm');

    const extensionless = resolveDbResetTargets({ ...options, dbFile: 'C:\\scratch\\dev' });
    expect(extensionless[0]).toBe('C:\\scratch\\dev');
    expect(extensionless).toContain('C:\\scratch\\dev-file-search.db');
  });

  it('keeps POSIX separators for POSIX platforms on every host', () => {
    for (const [targetPlatform, home] of [
      ['linux', '/home/dev'],
      ['darwin', '/Users/dev'],
    ] as const) {
      const defaults = resolveDbResetTargets({ dbFile: undefined, platform: targetPlatform, home });
      const family = resolveDbResetTargets({
        dbFile: '/tmp/scratch.db',
        platform: targetPlatform,
        home,
      });
      expect(defaults.every((target) => target.startsWith(`${home}/`))).toBe(true);
      expect([...defaults, ...family].some((target) => target.includes('\\'))).toBe(false);
    }
  });

  it.each([
    [
      'win32',
      'C:\\Users\\db-reset-fixture',
      'C:\\Users\\db-reset-fixture\\AppData\\Roaming\\emdash\\emdash4.db',
      'C:\\Users\\db-reset-fixture\\AppData\\Roaming\\emdash',
    ],
    [
      'win32',
      'C:\\Users\\db-reset-fixture',
      'C:/Users/db-reset-fixture/AppData/Roaming/Emdash-Canary/conversations.db',
      'C:/Users/db-reset-fixture/AppData/Roaming/Emdash-Canary',
    ],
    [
      'linux',
      '/home/db-reset-fixture',
      '/home/db-reset-fixture/.config/emdash/emdash4.db',
      '/home/db-reset-fixture/.config/emdash',
    ],
    [
      'darwin',
      '/Users/db-reset-fixture',
      '/Users/db-reset-fixture/Library/Application Support/Emdash/emdash4.db',
      '/Users/db-reset-fixture/Library/Application Support/Emdash',
    ],
  ] as const)(
    'refuses a %s production database override on every host',
    (targetPlatform, home, dbFile, dir) => {
      expect(() => runDbReset({ dbFile, platform: targetPlatform, home })).toThrow(
        `Refusing to reset the production profile at ${dir}. Pass --force to continue.`
      );
    }
  );

  it('recognizes Windows production profiles in any spelling on every host', () => {
    const home = 'C:\\Users\\db-reset-fixture';
    const options = { dbFile: undefined, platform: 'win32' as const, home };
    const roaming = `${home}\\AppData\\Roaming`;

    for (const dir of [
      `${roaming}\\emdash`,
      `${roaming}\\Emdash`,
      `${roaming}\\EMDASH-CANARY`,
      `${roaming}\\emdash-canary\\`,
      'C:/Users/db-reset-fixture/AppData/Roaming/emdash',
      'c:\\users\\DB-RESET-FIXTURE\\appdata\\roaming\\emdash',
    ]) {
      expect(isProductionUserDataDir(options, dir), dir).toBe(true);
    }
    for (const dir of [`${roaming}\\emdash-dev`, `${roaming}\\emdash\\checkout`, home]) {
      expect(isProductionUserDataDir(options, dir), dir).toBe(false);
    }
  });
});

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

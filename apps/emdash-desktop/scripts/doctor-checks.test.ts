import { describe, expect, it } from 'vitest';
import {
  betterSqliteBinaryCandidates,
  checkEscapeHatches,
  checkPinnedVersion,
  classifyElectronAbiProbe,
  formatReport,
  isNodeApiAddon,
  overallExitCode,
  parsePnpmVersion,
} from './doctor-checks.ts';

describe('checkPinnedVersion', () => {
  it('is ok when the actual version matches the pin', () => {
    const result = checkPinnedVersion('node', '24.14.0', '24.14.0');
    expect(result.status).toBe('ok');
  });

  it('fails with an actionable line on mismatch', () => {
    const result = checkPinnedVersion('node', '22.1.0', '24.14.0');
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('22.1.0');
    expect(result.detail).toContain('24.14.0');
    expect(result.fix).toContain('pnpm install');
  });

  it('fails when the actual version is unknown', () => {
    const result = checkPinnedVersion('pnpm', undefined, '10.28.2');
    expect(result.status).toBe('fail');
  });
});

describe('parsePnpmVersion', () => {
  it('extracts the pnpm version from npm_config_user_agent', () => {
    expect(parsePnpmVersion('pnpm/10.28.2 npm/? node/v24.14.0 darwin arm64')).toBe('10.28.2');
  });

  it('returns undefined for non-pnpm agents or missing values', () => {
    expect(parsePnpmVersion('npm/10.9.0 node/v22.0.0')).toBeUndefined();
    expect(parsePnpmVersion(undefined)).toBeUndefined();
  });
});

describe('classifyElectronAbiProbe', () => {
  const expectedElectronAbi = '143';

  it('treats an ABI mismatch citing the Electron ABI as correctly built', () => {
    const result = classifyElectronAbiProbe({
      loaded: false,
      errorMessage:
        'The module was compiled against a different Node.js version using NODE_MODULE_VERSION 143. This version of Node.js requires NODE_MODULE_VERSION 137.',
      expectedElectronAbi,
    });
    expect(result.status).toBe('ok');
  });

  it('accepts a Node-API binary that loads under system Node, as Electron loads it too', () => {
    const result = classifyElectronAbiProbe({
      loaded: true,
      binary: 'prebuilds/linux-arm64.node',
      nodeApi: true,
      expectedElectronAbi,
    });
    expect(result.status).toBe('ok');
    expect(result.detail).toContain('prebuilds/linux-arm64.node');
  });

  it('flags a non-Node-API copy that loads under system Node as wrongly built', () => {
    const result = classifyElectronAbiProbe({
      loaded: true,
      binary: 'build/Release/better_sqlite3.node',
      nodeApi: false,
      expectedElectronAbi,
    });
    expect(result.status).toBe('fail');
    expect(result.fix).toContain('pnpm run rebuild');
    expect(classifyElectronAbiProbe({ loaded: true, expectedElectronAbi }).status).toBe('fail');
  });

  it('flags a copy citing a different ABI as stale', () => {
    const result = classifyElectronAbiProbe({
      loaded: false,
      errorMessage: 'NODE_MODULE_VERSION 140. This version of Node.js requires 137.',
      expectedElectronAbi,
    });
    expect(result.status).toBe('fail');
  });

  it('flags a missing build', () => {
    const result = classifyElectronAbiProbe({
      loaded: false,
      errorMessage: "Cannot find module 'better-sqlite3'",
      expectedElectronAbi,
    });
    expect(result.status).toBe('fail');
    expect(result.fix).toBeDefined();
  });
});

describe('betterSqliteBinaryCandidates', () => {
  const compiled = ['build/Debug/better_sqlite3.node', 'build/Release/better_sqlite3.node'];

  it('prefers a compiled binary, then the prebuild for the platform, like the loader', () => {
    expect(betterSqliteBinaryCandidates('linux', 'arm64', false)).toEqual([
      ...compiled,
      'prebuilds/linux-arm64.node',
    ]);
    expect(betterSqliteBinaryCandidates('linux', 'x64', true)).toEqual([
      ...compiled,
      'prebuilds/linuxmusl-x64.node',
    ]);
    expect(betterSqliteBinaryCandidates('darwin', 'arm64', false)).toEqual([
      ...compiled,
      'prebuilds/darwin-arm64.node',
    ]);
    expect(betterSqliteBinaryCandidates('win32', 'x64', false)).toEqual([
      ...compiled,
      'prebuilds/win32-x64.node',
    ]);
  });

  it('only looks for a compiled binary where no prebuild ships', () => {
    expect(betterSqliteBinaryCandidates('linux', 'ia32', false)).toEqual(compiled);
    expect(betterSqliteBinaryCandidates('freebsd', 'x64', false)).toEqual(compiled);
  });
});

describe('isNodeApiAddon', () => {
  const bytes = (text: string) => new TextEncoder().encode(`\0ELF\0${text}\0`);

  it('recognizes modern and legacy Node-API registration', () => {
    expect(isNodeApiAddon(bytes('napi_register_module_v1'))).toBe(true);
    expect(isNodeApiAddon(bytes('napi_module_register'))).toBe(true);
  });

  it('rejects an addon built against a specific Node or Electron ABI', () => {
    expect(isNodeApiAddon(bytes('node_register_module_v150'))).toBe(false);
  });
});

describe('checkEscapeHatches', () => {
  it('reports no active hatches on a clean env', () => {
    const result = checkEscapeHatches({});
    expect(result.status).toBe('ok');
  });

  it('surfaces every active hatch by name', () => {
    const result = checkEscapeHatches({
      EMDASH_DB_FILE: '/tmp/x.db',
      EMDASH_DISABLE_NATIVE_DB: '1',
      HOME: '/Users/dev',
    });
    expect(result.status).toBe('warn');
    expect(result.detail).toContain('EMDASH_DB_FILE');
    expect(result.detail).toContain('EMDASH_DISABLE_NATIVE_DB');
    expect(result.detail).not.toContain('HOME');
  });
});

describe('formatReport and overallExitCode', () => {
  it('renders one line per check and fix lines for failures', () => {
    const report = formatReport([
      { name: 'node version', status: 'ok', detail: '24.14.0' },
      {
        name: 'playwright',
        status: 'fail',
        detail: 'missing',
        fix: 'pnpm exec playwright install',
      },
    ]);
    expect(report).toContain('node version');
    expect(report).toContain('pnpm exec playwright install');
  });

  it('exits non-zero only when a check failed', () => {
    expect(overallExitCode([{ name: 'a', status: 'ok', detail: '' }])).toBe(0);
    expect(
      overallExitCode([
        { name: 'a', status: 'ok', detail: '' },
        { name: 'b', status: 'warn', detail: '' },
        { name: 'c', status: 'info', detail: '' },
      ])
    ).toBe(0);
    expect(overallExitCode([{ name: 'a', status: 'fail', detail: '' }])).toBe(1);
  });
});

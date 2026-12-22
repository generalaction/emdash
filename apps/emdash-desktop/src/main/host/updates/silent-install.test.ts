import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ID, PRODUCT_NAME } from '@core/primitives/app-identity/api/app-identity';
import { canInstallSilently, NSIS_GUIDS } from './silent-install';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  access: vi.fn(),
}));

const RUNNING = 'D:\\Apps\\Émdash';
const KEY = `Software\\${NSIS_GUIDS[APP_ID]}`;
const NAMES = { HKCU: 'HKEY_CURRENT_USER', HKLM: 'HKEY_LOCAL_MACHINE' };

/** An InstallLocation on the key or only in a subkey, or the state of a scope that has none. */
type Scope =
  | { path: string }
  | { subkeyPath: string }
  | 'absent'
  | 'no value'
  | 'key denied'
  | 'scope denied'
  | 'no output';

const { platform, execPath } = process;

function installed(perUser: Scope, allUsers: Scope, uninstaller = true) {
  vi.mocked(access).mockImplementation(async (path) => {
    if (!uninstaller || path !== `${RUNNING}\\Uninstall ${PRODUCT_NAME}.exe`)
      throw new Error('ENOENT');
  });
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    args: string[],
    _options: object,
    done: (error: Error | null, stdout: string) => void
  ) => {
    const root = args[1]!.slice(0, 4) as 'HKCU' | 'HKLM';
    const scope = root === 'HKCU' ? perUser : allUsers;
    // reg.exe exits 1 both for a missing key and for one it cannot read.
    const fail = () => done(Object.assign(new Error('reg.exe'), { code: 1 }), '');
    if (args[0] === 'query') {
      if (scope === 'scope denied') return fail();
      const listed = `\r\n${NAMES[root]}\\Software\\Microsoft\r\n`;
      const own = scope === 'absent' ? '' : `${NAMES[root]}\\${KEY}\r\n`;
      return done(null, scope === 'no output' ? '' : listed + own);
    }
    if (scope === 'absent' || scope === 'key denied') return fail();
    const value = (path: string) => `"InstallLocation"="${path.replace(/\\/g, '\\\\')}"\r\n`;
    const own = typeof scope === 'object' && 'path' in scope ? value(scope.path) : '';
    const sub = typeof scope === 'object' && 'subkeyPath' in scope ? value(scope.subkeyPath) : '';
    const key = `${NAMES[root]}\\${KEY}`;
    // `reg export` also writes every subkey, each in its own section.
    const text = `\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[${key}]\r\n${own}"KeepShortcuts"="true"\r\n\r\n[${key}\\Sub]\r\n${sub}\r\n`;
    writeFileSync(args[2]!, text, 'utf16le');
    done(null, '');
  }) as unknown as typeof execFile);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('SystemRoot', 'C:\\Win');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.execPath = `${RUNNING}\\${PRODUCT_NAME}.exe`;
  // Relative folders would resolve to the running one.
  vi.spyOn(process, 'cwd').mockReturnValue('D:\\Apps');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.defineProperty(process, 'platform', { value: platform });
  process.execPath = execPath;
});

describe('canInstallSilently', () => {
  const running = { path: RUNNING };
  const other = { path: 'C:\\Installed\\Emdash' };

  it.each<[string, Scope, Scope, boolean]>([
    ['the running copy registered per user', running, 'absent', true],
    ['the running copy registered for all users', 'absent', running, true],
    [
      'the running folder in other case and form',
      { path: 'd:\\apps\\X\\..\\éMDASH\\' },
      'absent',
      true,
    ],
    ['only another folder registered', other, 'absent', false],
    ['an empty folder registered', { path: '' }, 'absent', false],
    ['a registration without a folder', 'no value', 'absent', false],
    ['the running folder only in a subkey', { subkeyPath: RUNNING }, 'absent', false],
    ['a relative folder', { path: 'Émdash' }, 'absent', false],
    ['a folder relative to a drive', { path: 'D:Émdash' }, 'absent', false],
    ['a folder without a drive', { path: '\\Apps\\Émdash' }, 'absent', false],
    ['a per-user and an all-users copy', running, other, false],
    ['no registered copy', 'absent', 'absent', false],
    ['access to the other key denied', running, 'key denied', false],
    ['access to the other scope denied', running, 'scope denied', false],
    ['an empty answer for the other scope', running, 'no output', false],
    ['access to the own key denied', 'key denied', 'absent', false],
  ])('with %s', async (_name, perUser, allUsers, expected) => {
    installed(perUser, allUsers);
    expect(await canInstallSilently()).toBe(expected);
  });

  it('is false for a copy without the NSIS uninstaller, such as an MSI install', async () => {
    installed(running, 'absent', false);
    expect(await canInstallSilently()).toBe(false);
  });

  it('runs reg.exe by full path, from the Windows directory', async () => {
    installed(running, 'absent');
    await canInstallSilently();
    const calls = vi.mocked(execFile).mock.calls.map(([file, , options]) => [file, options]);
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call).toEqual([
        'C:\\Win\\System32\\reg.exe',
        expect.objectContaining({ cwd: 'C:\\Win' }),
      ]);
    }
  });

  it('does not look anything up outside Windows', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    expect(await canInstallSilently()).toBe(true);
    expect(execFile).not.toHaveBeenCalled();
  });
});

it.each(Object.entries(NSIS_GUIDS))('uses the GUID electron-builder gives %s', (appId, guid) => {
  const namespace = Buffer.from('50e065bc313411e69bab38c9862bdaf3', 'hex');
  const hash = createHash('sha1').update(namespace).update(appId).digest().subarray(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  expect(guid.replaceAll('-', '')).toBe(hash.toString('hex'));
});

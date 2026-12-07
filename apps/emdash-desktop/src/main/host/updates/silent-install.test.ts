import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AppPathLookup from '@main/core/app/app-path-lookup';
import { runCommand } from '@main/core/app/app-path-lookup';
import { canInstallSilently, NSIS_GUIDS } from './silent-install';

vi.mock('node:fs', () => ({ existsSync: vi.fn() }));
vi.mock('@main/core/app/app-path-lookup', async (importOriginal) => ({
  ...(await importOriginal<typeof AppPathLookup>()),
  runCommand: vi.fn(),
}));

const found = { ok: true, stdout: '' } as const;
const missing = { ok: false, code: 1 } as const;
const failed = { ok: false, code: 'ENOENT' } as const;
type Lookup = typeof found | typeof missing | typeof failed;

const { platform, execPath } = process;

function installed(perUser: Lookup, allUsers: Lookup, uninstaller = true) {
  vi.mocked(existsSync).mockImplementation(
    (path) => uninstaller && path === 'D:\\Apps\\Emdash\\Uninstall Emdash.exe'
  );
  vi.mocked(runCommand).mockImplementation(async (_file, args) =>
    args[1]!.startsWith('HKCU\\') ? perUser : allUsers
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.execPath = 'D:\\Apps\\Emdash\\Emdash.exe';
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  process.execPath = execPath;
});

describe('canInstallSilently', () => {
  it.each([
    ['one per-user copy', found, missing, true],
    ['one all-users copy', missing, found, true],
    ['a per-user and an all-users copy', found, found, false],
    ['no registered copy', missing, missing, false],
    ['a failed per-user lookup', failed, found, false],
    ['a failed all-users lookup', found, failed, false],
  ])('with %s', async (_name, perUser, allUsers, expected) => {
    installed(perUser, allUsers);
    expect(await canInstallSilently()).toBe(expected);
  });

  it('is false for a copy without the NSIS uninstaller, such as an MSI install', async () => {
    installed(found, missing, false);
    expect(await canInstallSilently()).toBe(false);
  });

  it('does not look anything up outside Windows', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    expect(await canInstallSilently()).toBe(true);
    expect(runCommand).not.toHaveBeenCalled();
  });
});

it.each(Object.entries(NSIS_GUIDS))('uses the GUID electron-builder gives %s', (appId, guid) => {
  const namespace = Buffer.from('50e065bc313411e69bab38c9862bdaf3', 'hex');
  const hash = createHash('sha1').update(namespace).update(appId).digest().subarray(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  expect(guid.replaceAll('-', '')).toBe(hash.toString('hex'));
});

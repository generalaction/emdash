import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { APP_ID, PRODUCT_NAME } from '@core/primitives/app-identity/api/app-identity';
import { envValue } from '@main/core/app/app-path-lookup';

const REG_TIMEOUT_MS = 3_000;

/** electron-builder's NSIS GUIDs: UUID v5 of the app id. The installer registers under them. */
export const NSIS_GUIDS: Record<typeof APP_ID, string> = {
  'com.emdash.stable': '08411f99-9cb4-5850-8e23-4ddce9cac7dd',
  'com.emdash.canary': '67747cfa-8ccb-5fcb-9278-432fe286b0d2',
};

/** The output of `reg.exe`, or undefined if it failed. */
function runReg(args: string[]): Promise<string | undefined> {
  const systemRoot = envValue(process.env, 'SystemRoot', 'win32') || 'C:\\Windows';
  return new Promise((resolve) => {
    execFile(
      win32.join(systemRoot, 'System32', 'reg.exe'),
      args,
      { cwd: systemRoot, encoding: 'utf8', timeout: REG_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => resolve(error ? undefined : stdout)
    );
  });
}

/**
 * Where the NSIS copy of a scope is installed: null if none is registered, undefined if unknown.
 * `reg.exe` exits 1 for a missing key and for one it cannot read, so the parent's list of keys
 * decides whether the key is missing. `reg export` writes UTF-16, so any path reads back exactly.
 */
async function readInstallLocation(root: 'HKCU' | 'HKLM'): Promise<string | null | undefined> {
  const key = `Software\\${NSIS_GUIDS[APP_ID]}`;
  const listed = (await runReg(['query', `${root}\\Software`, '/reg:64']))?.trim().toLowerCase();
  if (!listed) return undefined;
  if (!listed.split(/\s*\n\s*/).some((line) => line.endsWith(`\\${key.toLowerCase()}`))) {
    return null;
  }
  const dir = await mkdtemp(join(tmpdir(), 'emdash-install-location-'));
  try {
    const file = join(dir, 'key.reg');
    const exported = await runReg(['export', `${root}\\${key}`, file, '/y', '/reg:64']);
    if (exported === undefined) return undefined;
    // Only the key's own section: subkeys follow under their own `[...]` headers.
    const text = (await readFile(file, 'utf16le')).split(/\r?\n\[/)[1] ?? '';
    const value = /^"InstallLocation"="((?:[^"\\]|\\.)+)"/im.exec(text)?.[1];
    const location = value?.replace(/\\(.)/g, '$1');
    return location && isFullPath(location) ? location : undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Absolute and with a drive or share, so `win32.resolve` adds nothing from the working directory. */
const isFullPath = (path: string) => win32.isAbsolute(path) && win32.parse(path).root.length > 1;

const folderKey = (folder: string) => win32.resolve(folder).replace(/\\+$/, '').toLowerCase();

/**
 * Whether a silent NSIS install updates the running copy and only that copy: the running folder is
 * the only one registered. With a per-user and an all-users copy, a silent install updates the
 * all-users one and removes the other. Over an MSI install it adds a second copy. The wizard stays
 * for those and whenever a lookup is unsure. Only the Windows updater reads the silent flag.
 */
export async function canInstallSilently(): Promise<boolean> {
  if (process.platform !== 'win32') return true;
  const running = win32.dirname(process.execPath);
  const uninstaller = win32.join(running, `Uninstall ${PRODUCT_NAME}.exe`);
  const isNsisCopy = await access(uninstaller).then(
    () => true,
    () => false
  );
  if (!isNsisCopy) return false;
  const locations = await Promise.all([readInstallLocation('HKCU'), readInstallLocation('HKLM')]);
  const [registered, ...others] = locations.filter((location) => location !== null);
  return !!registered && others.length === 0 && folderKey(registered) === folderKey(running);
}

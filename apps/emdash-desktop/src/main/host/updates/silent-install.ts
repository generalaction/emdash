import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { APP_ID, PRODUCT_NAME } from '@core/primitives/app-identity/api/app-identity';
import { envValue, runCommand } from '@main/core/app/app-path-lookup';

/** electron-builder's NSIS GUIDs: UUID v5 of the app id. The installer registers under them. */
export const NSIS_GUIDS: Record<typeof APP_ID, string> = {
  'com.emdash.stable': '08411f99-9cb4-5850-8e23-4ddce9cac7dd',
  'com.emdash.canary': '67747cfa-8ccb-5fcb-9278-432fe286b0d2',
};

async function isRegistered(root: 'HKCU' | 'HKLM'): Promise<boolean | undefined> {
  const systemRoot = envValue(process.env, 'SystemRoot', 'win32') || 'C:\\Windows';
  const result = await runCommand(
    win32.join(systemRoot, 'System32', 'reg.exe'),
    ['query', `${root}\\Software\\${NSIS_GUIDS[APP_ID]}`, '/v', 'InstallLocation', '/reg:64'],
    process.env,
    new AbortController().signal
  );
  if (result.ok) return true;
  return result.code === 1 ? false : undefined;
}

/**
 * Whether a silent NSIS install updates the running copy and only that copy. With a per-user and
 * an all-users copy registered it updates the all-users one and removes the other. Over an MSI
 * install it adds a second copy. The wizard lets the user choose, so those cases keep it, as does
 * a failed lookup. Only the Windows updater reads the silent flag.
 */
export async function canInstallSilently(): Promise<boolean> {
  if (process.platform !== 'win32') return true;
  const uninstaller = `Uninstall ${PRODUCT_NAME}.exe`;
  if (!existsSync(win32.join(win32.dirname(process.execPath), uninstaller))) return false;
  const [perUser, allUsers] = await Promise.all([isRegistered('HKCU'), isRegistered('HKLM')]);
  return perUser !== undefined && allUsers !== undefined && perUser !== allUsers;
}

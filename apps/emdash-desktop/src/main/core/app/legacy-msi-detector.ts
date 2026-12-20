import { execFile } from 'node:child_process';
import { dirname, win32 } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const UNINSTALL_ROOT = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';

type RegistryEntry = Record<string, string>;

export type LegacyMsiDetectorOptions = {
  platform?: NodeJS.Platform;
  productName?: string;
  installLocation?: string;
  queryRegistry?: () => Promise<string>;
};

function parseRegistryOutput(output: string): RegistryEntry[] {
  const entries: RegistryEntry[] = [];
  let entry: RegistryEntry | undefined;

  for (const line of output.split(/\r?\n/)) {
    if (/^HKEY_CURRENT_USER\\/i.test(line.trim())) {
      if (entry) entries.push(entry);
      entry = {};
      continue;
    }
    const match = /^\s{2,}(\S+)\s+REG_\S+\s*(.*)$/.exec(line);
    if (entry && match) entry[match[1]] = match[2].trim();
  }
  if (entry) entries.push(entry);
  return entries;
}

function normalizeLocation(value: string): string {
  return win32
    .normalize(value.trim().replace(/^"|"$/g, ''))
    .replace(/[\\/]+$/, '')
    .toLowerCase();
}

function matchesProduct(displayName: string | undefined, productName: string): boolean {
  if (!displayName) return false;
  const name = displayName.trim().toLowerCase();
  const product = productName.trim().toLowerCase();
  return name === product || name.startsWith(`${product} `);
}

function uninstallLocation(uninstallString: string | undefined): string | undefined {
  if (!uninstallString) return undefined;
  const match = /"([^"]+)"|(\S+)/.exec(uninstallString);
  const executable = match?.[1] ?? match?.[2];
  if (!executable || /msiexec(?:\.exe)?$/i.test(executable)) return undefined;
  return win32.dirname(executable);
}

async function queryUserUninstallRegistry(): Promise<string> {
  const result = await execFileAsync('reg.exe', ['query', UNINSTALL_ROOT, '/s'], {
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  return result.stdout;
}

/** Detects a legacy MSI registration without changing installer or registry state. */
export async function detectLegacyMsiInstall(
  options: LegacyMsiDetectorOptions = {}
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return false;

  const productName = options.productName ?? 'Emdash';
  const installLocation = normalizeLocation(options.installLocation ?? dirname(process.execPath));
  let output: string;
  try {
    output = await (options.queryRegistry ?? queryUserUninstallRegistry)();
  } catch {
    return false;
  }

  return parseRegistryOutput(output).some((entry) => {
    if (!matchesProduct(entry.DisplayName, productName)) return false;
    const registeredLocation = entry.InstallLocation || uninstallLocation(entry.UninstallString);
    if (!registeredLocation || normalizeLocation(registeredLocation) !== installLocation) {
      return false;
    }
    const windowsInstaller = entry.WindowsInstaller?.toLowerCase() === '0x1';
    const msiUninstall = /(?:^|[\\/\s])msiexec(?:\.exe)?(?:\s|$)/i.test(
      entry.UninstallString ?? ''
    );
    return windowsInstaller || msiUninstall;
  });
}

export { parseRegistryOutput };

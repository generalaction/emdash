import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { promisify } from 'node:util';
import {
  isFullyQualifiedWindowsPath,
  withWindowsSafeExeSearchEnv,
} from '@emdash/core/primitives/exec/node';

function getWindowsEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  return Object.entries(env).find(
    ([name, value]) => name.toLowerCase() === lower && value !== undefined
  )?.[1];
}

const execFileAsync = promisify(execFile);
const UNINSTALL_ROOT = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
const MAX_REGISTRY_EXPORT_BYTES = 8 * 1024 * 1024;

type RegistryValue = string | number;
type RegistryEntry = Record<string, RegistryValue>;

export type LegacyMsiDetectorOptions = {
  platform?: NodeJS.Platform;
  productName?: string;
  installLocation?: string;
  env?: NodeJS.ProcessEnv;
  queryRegistry?: () => Promise<string>;
  hasNsisUninstaller?: (installLocation: string, productName: string) => Promise<boolean>;
};

function unescapeRegistryString(value: string): string {
  return value.replace(/\\(.)/g, '$1');
}

function parseQuotedValue(value: string): string | undefined {
  const match = /^"((?:[^"\\]|\\.)*)"/.exec(value.trim());
  return match ? unescapeRegistryString(match[1]!) : undefined;
}

function parseExpandString(value: string, env: NodeJS.ProcessEnv): string | undefined {
  const bytes = value
    .replace(/^hex\(2\):/i, '')
    .match(/[0-9a-f]{2}/gi)
    ?.map((byte) => Number.parseInt(byte, 16));
  if (!bytes) return undefined;
  return Buffer.from(bytes)
    .toString('utf16le')
    .replace(/\0+$/, '')
    .replace(/%([^%]+)%/g, (all, name: string) => env[name] ?? all);
}

function parseRegistryValue(value: string, env: NodeJS.ProcessEnv): RegistryValue | undefined {
  const trimmed = value.trim();
  if (trimmed.startsWith('"')) return parseQuotedValue(trimmed);
  const dword = /^dword:([0-9a-f]+)$/i.exec(trimmed);
  if (dword) return Number.parseInt(dword[1]!, 16);
  if (/^hex\(2\):/i.test(trimmed)) return parseExpandString(trimmed, env);
  return undefined;
}

function parseRegistryExport(
  output: string,
  env: NodeJS.ProcessEnv = process.env
): RegistryEntry[] {
  const entries: RegistryEntry[] = [];
  let entry: RegistryEntry | undefined;
  const lines = output.replace(/^\uFEFF/, '').split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trimEnd();
    if (/^\[[^\]]+\]$/.test(line.trim())) {
      if (entry) entries.push(entry);
      entry = {};
      continue;
    }
    if (!entry) continue;
    const match = /^"((?:[^"\\]|\\.)*)"=(.*)$/.exec(line.trim());
    if (!match) continue;

    let rawValue = match[2]!.trim();
    while (/\\\s*$/.test(rawValue) && index + 1 < lines.length) {
      rawValue = `${rawValue.replace(/\\\s*$/, '')}${lines[++index]!.trim()}`;
    }
    const parsed = parseRegistryValue(rawValue, env);
    if (parsed !== undefined) entry[unescapeRegistryString(match[1]!)] = parsed;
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

function matchesProduct(displayName: RegistryValue | undefined, productName: string): boolean {
  if (typeof displayName !== 'string') return false;
  const name = displayName.trim().toLowerCase();
  const product = productName.trim().toLowerCase();
  return name === product || name.startsWith(`${product} `);
}

function uninstallExecutable(uninstallString: RegistryValue | undefined): string | undefined {
  if (typeof uninstallString !== 'string') return undefined;
  const match = /^"([^"]+)"|(\S+)/.exec(uninstallString);
  return match?.[1] ?? match?.[2];
}

function uninstallLocation(uninstallString: RegistryValue | undefined): string | undefined {
  const executable = uninstallExecutable(uninstallString);
  if (!executable || /msiexec(?:\.exe)?$/i.test(executable)) return undefined;
  return win32.dirname(executable);
}

function entryLocation(entry: RegistryEntry): string | undefined {
  return typeof entry.InstallLocation === 'string'
    ? entry.InstallLocation
    : uninstallLocation(entry.UninstallString);
}

function isMsiEntry(entry: RegistryEntry): boolean {
  const executable = uninstallExecutable(entry.UninstallString);
  return (
    entry.WindowsInstaller === 1 ||
    (executable !== undefined && /(?:^|[\\/])msiexec(?:\.exe)?$/i.test(executable))
  );
}

function isNsisEntry(entry: RegistryEntry, productName: string): boolean {
  if (isMsiEntry(entry) || typeof entry.UninstallString !== 'string') return false;
  const executable = uninstallExecutable(entry.UninstallString);
  if (!executable) return false;
  return win32.basename(executable).toLowerCase() === `uninstall ${productName}.exe`.toLowerCase();
}

async function queryUserUninstallRegistry(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'emdash-uninstall-'));
  try {
    const file = join(dir, 'uninstall.reg');
    const systemRoot = getWindowsEnvValue(env, 'SystemRoot');
    const root = systemRoot && isFullyQualifiedWindowsPath(systemRoot) ? systemRoot : 'C:\\Windows';
    await execFileAsync(`${root}\\System32\\reg.exe`, ['export', UNINSTALL_ROOT, file, '/y'], {
      cwd: root,
      windowsHide: true,
      env: withWindowsSafeExeSearchEnv(env, 'win32'),
    });
    const data = await readFile(file);
    if (data.length > MAX_REGISTRY_EXPORT_BYTES) throw new Error('Registry export is too large');
    return data.toString('utf16le').replace(/^\uFEFF/, '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function defaultHasNsisUninstaller(installLocation: string, productName: string) {
  try {
    await access(join(installLocation, `Uninstall ${productName}.exe`));
    return true;
  } catch {
    return false;
  }
}

/** Detects a legacy MSI registration without changing installer or registry state. */
export async function detectLegacyMsiInstall(
  options: LegacyMsiDetectorOptions = {}
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return false;

  const productName = options.productName ?? 'Emdash';
  const processLocation = dirname(process.execPath);
  const location = options.installLocation ?? processLocation;
  const installLocation = normalizeLocation(location);
  let output: string;
  try {
    output = await (options.queryRegistry ?? (() => queryUserUninstallRegistry(options.env)))();
  } catch {
    return false;
  }

  const entries = parseRegistryExport(output, options.env);
  const atLocation = entries.filter(
    (entry) =>
      matchesProduct(entry.DisplayName, productName) &&
      entryLocation(entry) !== undefined &&
      normalizeLocation(entryLocation(entry)!) === installLocation
  );
  if (!atLocation.some(isMsiEntry)) return false;
  if (atLocation.some((entry) => isNsisEntry(entry, productName))) return true;
  return (options.hasNsisUninstaller ?? defaultHasNsisUninstaller)(location, productName);
}

export { parseRegistryExport, parseRegistryValue };

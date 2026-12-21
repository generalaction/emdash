import { exec, execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isFullyQualifiedWindowsPath,
  withWindowsSafeExeSearchEnv,
} from '@emdash/core/primitives/exec/node';
import { app } from 'electron';

function getWindowsEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  return Object.entries(env).find(
    ([name, value]) => name.toLowerCase() === lower && value !== undefined
  )?.[1];
}
import { buildExternalToolEnv } from '@main/lib/childProcessEnv';

const UNKNOWN_VERSION = 'unknown';

function windowsPowerShellExecutable(): string {
  const root = getWindowsEnvValue(process.env, 'SystemRoot');
  const systemRoot = root && isFullyQualifiedWindowsPath(root) ? root : 'C:\\Windows';
  return `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

function externalToolEnv(): NodeJS.ProcessEnv {
  const env = buildExternalToolEnv();
  return process.platform === 'win32' ? withWindowsSafeExeSearchEnv(env, 'win32') : env;
}

export const execCommand = (
  command: string,
  opts?: { maxBuffer?: number; timeout?: number }
): Promise<string> =>
  new Promise((resolve, reject) => {
    exec(
      command,
      {
        maxBuffer: opts?.maxBuffer ?? 8 * 1024 * 1024,
        timeout: opts?.timeout ?? 30_000,
        env: externalToolEnv(),
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) return reject(error);
        resolve(stdout ?? '');
      }
    );
  });

export const execFileCommand = (
  file: string,
  args: string[],
  opts?: { timeout?: number }
): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: opts?.timeout ?? 30_000,
        env: externalToolEnv(),
      },
      (error) => {
        if (error) return reject(error);
        resolve();
      }
    );
  });

export const spawnDetachedCommand = (file: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      detached: true,
      env: externalToolEnv(),
      stdio: 'ignore',
    });

    const handleError = (error: Error) => reject(error);

    child.once('error', handleError);
    child.once('spawn', () => {
      child.removeListener('error', handleError);
      child.unref();
      resolve();
    });
  });

const execFileOutput = (
  file: string,
  args: string[],
  opts?: { maxBuffer?: number; timeout?: number; includeStderr?: boolean }
): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        maxBuffer: opts?.maxBuffer ?? 8 * 1024 * 1024,
        timeout: opts?.timeout ?? 30_000,
        env: externalToolEnv(),
      },
      (error, stdout, stderr) => {
        if (error) return reject(error);
        resolve(`${stdout ?? ''}${opts?.includeStderr ? (stderr ?? '') : ''}`);
      }
    );
  });

export const escapeAppleScriptString = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

// ─── Font discovery ───────────────────────────────────────────────────────────

const dedupeAndSortFonts = (fonts: string[]): string[] => {
  const unique = Array.from(new Set(fonts.map((f) => f.trim()).filter(Boolean)));
  return unique.sort((a, b) => a.localeCompare(b));
};

const listInstalledFontsMac = async (): Promise<string[]> => {
  const script = `
ObjC.import('AppKit')
const families = $.NSFontManager.sharedFontManager.availableFontFamilies
const result = []
for (let i = 0; i < families.count; i++) {
  result.push(ObjC.unwrap(families.objectAtIndex(i)))
}
console.log(result.join('\\n'))
`;
  const output = await execFileOutput('osascript', ['-l', 'JavaScript', '-e', script], {
    includeStderr: true,
    timeout: 5_000,
  });
  return dedupeAndSortFonts(output.split('\n'));
};

const listInstalledFontsLinux = async (): Promise<string[]> => {
  const stdout = await execCommand('fc-list : family', { timeout: 30_000 });
  const fonts = stdout
    .split('\n')
    .flatMap((line) => line.split(','))
    .map((font) => font.trim())
    .filter(Boolean);
  return dedupeAndSortFonts(fonts);
};

const listInstalledFontsWindows = async (): Promise<string[]> => {
  const script =
    "$fonts = Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts';" +
    "$props = $fonts.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' };" +
    "$props | ForEach-Object { ($_.Name -replace '\\s*\\(.*\\)$','').Trim() }";
  const stdout = await execFileOutput(
    windowsPowerShellExecutable(),
    ['-NoProfile', '-Command', script],
    { timeout: 30_000 }
  );
  return dedupeAndSortFonts(
    stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  );
};

export const listInstalledFontsAll = async (): Promise<string[]> => {
  switch (process.platform) {
    case 'darwin':
      return listInstalledFontsMac();
    case 'linux':
      return listInstalledFontsLinux();
    case 'win32':
      return listInstalledFontsWindows();
    default:
      return [];
  }
};

// ─── App version ─────────────────────────────────────────────────────────────

const readPackageVersion = async (packageJsonPath: string): Promise<string | null> => {
  try {
    const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf-8'));
    if (packageJson.name === 'emdash' && packageJson.version) {
      return packageJson.version as string;
    }
  } catch {
    // Ignore missing or malformed package.json; try the next path.
  }
  return null;
};

export const resolveAppVersion = async (): Promise<string> => {
  try {
    const version = app.getVersion();
    if (version && version !== '0.0.0') return version;
  } catch {
    // fall through
  }

  const possiblePaths = [
    join(__dirname, '../../package.json'),
    join(process.cwd(), 'package.json'),
    join(app.getAppPath(), 'package.json'),
  ];

  for (const packageJsonPath of possiblePaths) {
    const version = await readPackageVersion(packageJsonPath);
    if (version) return version;
  }

  try {
    return app.getVersion();
  } catch {
    return UNKNOWN_VERSION;
  }
};

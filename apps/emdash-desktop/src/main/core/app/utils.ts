import { exec, execFile, spawn } from 'node:child_process';
import {
  isFullyQualifiedWindowsPath,
  withWindowsSafeExeSearchEnv,
} from '@emdash/core/primitives/exec/node';
import { app } from 'electron';
import { getWindowsEnvValue } from '@main/core/utils/exec';
import { buildExternalToolEnv } from '@main/lib/childProcessEnv';

function windowsPowerShellExecutable(): string {
  const root = getWindowsEnvValue(process.env, 'SystemRoot');
  const systemRoot = root && isFullyQualifiedWindowsPath(root) ? root : 'C:\\Windows';
  return `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

function externalToolEnv(): NodeJS.ProcessEnv {
  const env = buildExternalToolEnv();
  return process.platform === 'win32' ? withWindowsSafeExeSearchEnv(env, 'win32') : env;
}

export const execCommand = (command: string): Promise<string> =>
  new Promise((resolve, reject) => {
    exec(
      command,
      {
        maxBuffer: 8 * 1024 * 1024,
        timeout: 30_000,
        env: externalToolEnv(),
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) return reject(error);
        resolve(stdout ?? '');
      }
    );
  });

export const execFileCommand = (file: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: 30_000,
        env: externalToolEnv(),
        windowsHide: true,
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
  opts?: { timeout?: number; includeStderr?: boolean }
): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        maxBuffer: 8 * 1024 * 1024,
        timeout: opts?.timeout ?? 30_000,
        env: externalToolEnv(),
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) return reject(error);
        resolve(`${stdout ?? ''}${opts?.includeStderr ? (stderr ?? '') : ''}`);
      }
    );
  });

export const escapeAppleScriptString = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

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
  const stdout = await execCommand('fc-list : family');
  return dedupeAndSortFonts(stdout.split(/[\n,]/));
};

/**
 * Fonts installed for all users are registered under HKLM, fonts installed for one user under HKCU,
 * a key that may not exist. Windows PowerShell prints in the console's OEM code page, so the names
 * go through a UTF-8 writer without a BOM. The registry is read without cmdlets: loading their
 * module can write progress records to stderr. Where AppLocker or WDAC restricts PowerShell's
 * language mode, .NET methods are blocked, so there cmdlets print the names in the OEM code page.
 */
const listInstalledFontsWindows = async (): Promise<string[]> => {
  const fontsKey = 'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts';
  const script =
    "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { " +
    `(Get-Item -Path 'HKLM:\\${fontsKey}', 'HKCU:\\${fontsKey}' -ErrorAction SilentlyContinue).Property ` +
    "-replace '\\s*\\(.*\\)$', ''; exit 0 } " +
    '$out = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false)); ' +
    'try { ' +
    'foreach ($hive in [Microsoft.Win32.Registry]::LocalMachine, [Microsoft.Win32.Registry]::CurrentUser) { ' +
    `$key = $hive.OpenSubKey('${fontsKey}'); ` +
    'if ($null -ne $key) { ' +
    "try { foreach ($name in $key.GetValueNames()) { $out.WriteLine(($name -replace '\\s*\\(.*\\)$', '')) } } " +
    'finally { $key.Dispose() } ' +
    '} } } finally { $out.Dispose() }';
  const stdout = await execFileOutput(
    windowsPowerShellExecutable(),
    ['-NoProfile', '-Command', script],
    { timeout: 30_000 }
  );
  return dedupeAndSortFonts(stdout.split('\n'));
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

export const resolveAppVersion = async (): Promise<string> => app.getVersion();

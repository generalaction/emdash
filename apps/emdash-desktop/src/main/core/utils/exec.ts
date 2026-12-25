import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  isFullyQualifiedWindowsPath,
  withWindowsSafeExeSearchEnv,
} from '@emdash/core/primitives/exec/node';
import { classifySpawnPurpose, recordSpawn } from '@emdash/shared/perf';

function getWindowsEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  return Object.entries(env).find(
    ([name, value]) => name.toLowerCase() === lower && value !== undefined
  )?.[1];
}
import type { CommandRunner } from '@core/primitives/command-runner/api/command-runner';

const execFileAsync = promisify(execFile);

export const runLocalCommand: CommandRunner = async (command, args = [], opts = {}) => {
  recordSpawn(classifySpawnPurpose(command, args), command);
  const { stdout, stderr } = await execFileAsync(command, args, {
    timeout: opts.timeout,
    windowsHide: true,
    env:
      process.platform === 'win32' ? withWindowsSafeExeSearchEnv(process.env, 'win32') : undefined,
  });
  return { stdout, stderr };
};

function windowsExecutableExtensions(env: NodeJS.ProcessEnv): string[] {
  const pathExt = getWindowsEnvValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD';
  return pathExt
    .split(';')
    .map((extension) => extension.trim().toLowerCase())
    .filter(Boolean)
    .map((extension) => (extension.startsWith('.') ? extension : `.${extension}`));
}

function findExecutableOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const pathValue = process.platform === 'win32' ? getWindowsEnvValue(env, 'PATH') : env.PATH;
  if (!pathValue) return null;

  const extensions =
    process.platform === 'win32' && !path.extname(name)
      ? ['', ...windowsExecutableExtensions(env)]
      : [''];

  const pathApi = process.platform === 'win32' ? path.win32 : path;
  const delimiter = process.platform === 'win32' ? path.win32.delimiter : path.delimiter;
  for (const rawDirectory of pathValue.split(delimiter)) {
    const directory = rawDirectory.trim().replace(/^"(.*)"$/, '$1');
    if (!directory || (process.platform === 'win32' && !isFullyQualifiedWindowsPath(directory)))
      continue;

    for (const extension of extensions) {
      const candidate = pathApi.join(directory, `${name}${extension}`);
      try {
        if (process.platform === 'win32') {
          if (!fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
        } else {
          fs.accessSync(candidate, fs.constants.X_OK);
          if (!fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
        }
        return candidate;
      } catch {}
    }
  }

  return null;
}

export function resolveGitBin(env: NodeJS.ProcessEnv = process.env): string {
  const pathGit = findExecutableOnPath('git', env);
  const candidates = [
    (env.GIT_PATH || '').trim(),
    pathGit,
    ...(process.platform === 'win32'
      ? []
      : ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git']),
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return 'git';
}

/** Git executable used for local and remote commands. */
export const GIT_EXECUTABLE = resolveGitBin();

export function getGitExecutable(connectionId?: string): string {
  return connectionId ? 'git' : GIT_EXECUTABLE;
}

import os from 'node:os';
import { currentAgentEnvPlatform } from '#primitives/agent-env/api';
import {
  applyGitCredentialsToEnv,
  type GitCredentialsSessionSpec,
} from '#primitives/git-credentials/api';
import type { ResolvedPtyShellProfile } from './local-spawn';

/**
 * Defaults for PTYs that emdash renders in xterm (interactive terminals and TUI
 * agents). FORCE_HYPERLINK makes TUIs emit OSC 8 links, which stay clickable
 * when a TUI hard-wraps a URL; hyperlink detection doesn't recognize
 * TERM_PROGRAM=emdash. Callers apply these under the host and provider env so
 * an explicit value wins. Not for ACP tool terminals or scripts, whose output
 * isn't rendered by xterm.
 */
export const XTERM_PTY_DEFAULT_ENV: Readonly<Record<string, string>> = {
  FORCE_HYPERLINK: '1',
};

/**
 * Makes the character encoding of a PTY UTF-8 when the inherited env leaves it at C/POSIX, as
 * GUI launches, containers and bare SSH hosts do. The first non-empty of LC_ALL, LC_CTYPE and
 * LANG decides the encoding, and that variable is replaced. LC_ALL is dropped, never set: it
 * would override every other category. A LANG that names a language is kept when another variable
 * decides. Apply this to the inherited env, below explicit overrides.
 */
export function withUtf8Locale(
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  if (platform === 'win32') return env;
  const key = (['LC_ALL', 'LC_CTYPE', 'LANG'] as const).find((name) => env[name]) ?? 'LANG';
  if (isUtf8Locale(key, env[key] ?? '', platform)) return env;
  if (key === 'LC_ALL') {
    const { LC_ALL: _dropped, ...rest } = env;
    return withUtf8Locale(rest, platform);
  }
  // Older macOS releases have no C.UTF-8; minimal Linux hosts may have nothing else.
  const fallback = platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
  const result = { ...env, [key]: fallback };
  // Ubuntu 26.04's `ls` (uutils) reads LANG but ignores LC_CTYPE.
  if (/^(C|POSIX)?$/.test(env.LANG ?? '')) result.LANG = fallback;
  return result;
}

function isUtf8Locale(key: string, value: string, platform: NodeJS.Platform): boolean {
  // A bare `UTF-8` exists only on macOS, and only for LC_CTYPE; elsewhere it falls back to C.
  if (platform === 'darwin' && key === 'LC_CTYPE' && /^utf-8$/i.test(value)) return true;
  return /^[^.@]*\.utf-?8(@[^@]*)?$/i.test(value);
}

export function buildTerminalEnv(options: {
  shellProfile?: ResolvedPtyShellProfile;
  baseEnv: NodeJS.ProcessEnv | Record<string, string | undefined>;
  overrides?: Record<string, string | undefined>;
  /**
   * Per-session git credential behavior (spec: github-git-settings §4).
   * Applied last so scrubbing ("none") wins over base env and overrides;
   * absent means native/system behavior.
   */
  gitCredentials?: GitCredentialsSessionSpec;
  platform?: NodeJS.Platform;
}): Record<string, string> {
  const platform = options.platform ?? process.platform;
  const source = options.baseEnv;
  const inherited: Record<string, string> = {};
  for (const [key, val] of Object.entries(source)) {
    if (val !== undefined) inherited[key] = val;
  }
  const env = withUtf8Locale(inherited, platform);

  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'emdash';

  if (platform !== 'win32') {
    env.SHELL =
      options.shellProfile?.family === 'posix' || options.shellProfile?.family === 'csh'
        ? options.shellProfile.executable
        : (env.SHELL ?? (platform === 'darwin' ? '/bin/zsh' : '/bin/bash'));
  } else if (source.SHELL) {
    env.SHELL = source.SHELL;
  }

  env.HOME ??= os.homedir();

  for (const [key, val] of Object.entries(options.overrides ?? {})) {
    if (val === undefined) delete env[key];
    else env[key] = val;
  }

  return applyGitCredentialsToEnv(env, options.gitCredentials, currentAgentEnvPlatform(platform));
}

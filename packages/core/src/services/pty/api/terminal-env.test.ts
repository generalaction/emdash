import { describe, expect, it } from 'vitest';
import { currentAgentEnvPlatform } from '#primitives/agent-env/api';
import {
  gitCredentialHelperCommand,
  type GitCredentialsSessionSpec,
} from '#primitives/git-credentials/api';
import { buildTerminalEnv } from './terminal-env';

const channel = { port: 51234, nonce: 'session-nonce' };

const MODES: Record<string, GitCredentialsSessionSpec | undefined> = {
  'effective-account': { mode: 'effective-account', channel, hosts: ['github.com'] },
  system: { mode: 'system' },
  none: { mode: 'none' },
  absent: undefined,
};

describe('buildTerminalEnv git credentials', () => {
  it('effective-account wires the helper config and channel env', () => {
    const env = buildTerminalEnv({
      baseEnv: { PATH: '/bin' },
      gitCredentials: MODES['effective-account'],
    });
    expect(env.EMDASH_GIT_CREDENTIAL_PORT).toBe('51234');
    expect(env.EMDASH_GIT_CREDENTIAL_NONCE).toBe('session-nonce');
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_CONFIG_PARAMETERS).toContain("'credential.https://github.com.helper'=''");
    expect(env.GIT_CONFIG_PARAMETERS).toContain(
      gitCredentialHelperCommand(currentAgentEnvPlatform())
    );
  });

  it('none scrubs credential helpers even when overrides set them', () => {
    const env = buildTerminalEnv({
      baseEnv: { PATH: '/bin', GIT_ASKPASS: '/usr/local/bin/gh-askpass' },
      overrides: { GIT_ASKPASS: '/usr/local/bin/other-askpass' },
      gitCredentials: MODES.none,
    });
    expect(env.GIT_ASKPASS).toBe('');
    expect(env.SSH_ASKPASS).toBe('');
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_CONFIG_PARAMETERS).toBe("'credential.helper'=''");
  });

  it('system and absent leave credential-related env untouched', () => {
    for (const spec of [MODES.system, MODES.absent]) {
      const env = buildTerminalEnv({
        baseEnv: { PATH: '/bin', GIT_ASKPASS: '/usr/local/bin/gh-askpass' },
        ...(spec ? { gitCredentials: spec } : {}),
      });
      expect(env.GIT_ASKPASS).toBe('/usr/local/bin/gh-askpass');
      expect(env.GIT_CONFIG_COUNT).toBeUndefined();
      expect(env.EMDASH_GIT_CREDENTIAL_PORT).toBeUndefined();
    }
  });
});

describe('buildTerminalEnv UTF-8 locale', () => {
  const FALLBACK = { linux: 'C.UTF-8', darwin: 'en_US.UTF-8' } as const;
  const VALUES = [undefined, '', 'C', 'POSIX', 'de_DE.ISO-8859-1', 'de_DE.UTF-8'];
  const COMBINATIONS = VALUES.flatMap((LC_ALL) =>
    VALUES.flatMap((LC_CTYPE) => VALUES.map((LANG) => ({ LC_ALL, LC_CTYPE, LANG })))
  );

  type Locale = { LC_ALL?: string; LC_CTYPE?: string; LANG?: string };
  function localeFor(platform: NodeJS.Platform, baseEnv: Locale, overrides?: Locale) {
    const env = buildTerminalEnv({ baseEnv, overrides, platform });
    return Object.fromEntries(
      Object.entries(env).filter(([key]) => key === 'LANG' || key.startsWith('LC_'))
    );
  }
  const defined = (locale: Locale) =>
    Object.fromEntries(Object.entries(locale).filter(([, value]) => value !== undefined));
  const encodingLocale = (locale: Locale) => locale.LC_ALL || locale.LC_CTYPE || locale.LANG;

  describe.each(['linux', 'darwin'] as const)('on %s', (platform) => {
    const fallback = FALLBACK[platform];

    it.each(COMBINATIONS)(
      'resolves LC_ALL=$LC_ALL LC_CTYPE=$LC_CTYPE LANG=$LANG to UTF-8',
      (input) => {
        const result = localeFor(platform, input);
        if (encodingLocale(input) === 'de_DE.UTF-8') {
          expect(result).toEqual(defined(input));
          return;
        }
        expect(['de_DE.UTF-8', fallback]).toContain(encodingLocale(result));
        // LC_ALL is only ever removed; anything else that changes becomes the fallback.
        if (input.LC_ALL) expect(result).not.toHaveProperty('LC_ALL');
        else expect(result.LC_ALL).toBe(input.LC_ALL);
        for (const key of ['LC_CTYPE', 'LANG'] as const) {
          if (result[key] !== input[key]) expect(result[key]).toBe(fallback);
        }
        // A LANG that names a language is kept unless it decides the encoding itself.
        if (input.LC_CTYPE && input.LANG?.startsWith('de_DE')) {
          expect(result.LANG).toBe(input.LANG);
        }
      }
    );

    it.each<[string, Locale, Locale]>([
      ['nothing set', {}, { LANG: fallback }],
      ['LANG=C', { LANG: 'C' }, { LANG: fallback }],
      ['LC_ALL=C alone', { LC_ALL: 'C' }, { LANG: fallback }],
      [
        'LC_ALL=POSIX over a UTF-8 LANG',
        { LC_ALL: 'POSIX', LANG: 'de_DE.UTF-8' },
        { LANG: 'de_DE.UTF-8' },
      ],
      [
        'LC_CTYPE=POSIX over a UTF-8 LANG',
        { LC_CTYPE: 'POSIX', LANG: 'de_DE.UTF-8' },
        { LC_CTYPE: fallback, LANG: 'de_DE.UTF-8' },
      ],
      [
        'every variable non-UTF-8',
        { LC_ALL: 'C', LC_CTYPE: 'POSIX', LANG: 'C' },
        { LC_CTYPE: fallback, LANG: fallback },
      ],
      ['LC_CTYPE=POSIX alone', { LC_CTYPE: 'POSIX' }, { LC_CTYPE: fallback, LANG: fallback }],
      [
        'LC_CTYPE=C over a non-UTF-8 language',
        { LC_CTYPE: 'C', LANG: 'de_DE.ISO-8859-1' },
        { LC_CTYPE: fallback, LANG: 'de_DE.ISO-8859-1' },
      ],
    ])('changes only what it must with %s', (_name, input, expected) => {
      expect(localeFor(platform, input)).toEqual(expected);
    });

    it.each(['en_US.UTF-8', 'de_DE.utf8', 'C.UTF-8', 'C.utf8', 'ja_JP.Utf-8', 'sr_RS.UTF-8@latin'])(
      'keeps %s',
      (value) => {
        for (const key of ['LC_ALL', 'LC_CTYPE', 'LANG'] as const) {
          expect(localeFor(platform, { [key]: value })).toEqual({ [key]: value });
        }
      }
    );

    it('keeps the other locale categories', () => {
      const other = { LC_TIME: 'C', LC_COLLATE: 'POSIX', LC_MESSAGES: 'fr_FR.UTF-8' };
      expect(localeFor(platform, { LANG: 'de_DE.UTF-8', ...other } as Locale)).toEqual({
        LANG: 'de_DE.UTF-8',
        ...other,
      });
      expect(localeFor(platform, { LC_ALL: 'C', ...other } as Locale)).toEqual({
        LANG: fallback,
        ...other,
      });
    });

    it('lets explicit overrides win', () => {
      expect(localeFor(platform, {}, { LANG: 'POSIX' })).toEqual({ LANG: 'POSIX' });
      expect(localeFor(platform, { LC_ALL: 'POSIX' }, { LC_ALL: 'C' })).toEqual({
        LC_ALL: 'C',
        LANG: fallback,
      });
    });
  });

  it('accepts a bare UTF-8 only where it works: LC_CTYPE on macOS', () => {
    expect(localeFor('darwin', { LC_CTYPE: 'UTF-8' })).toEqual({ LC_CTYPE: 'UTF-8' });
    expect(localeFor('darwin', { LANG: 'UTF-8' })).toEqual({ LANG: 'en_US.UTF-8' });
    // SSH from macOS forwards this value to Linux hosts, which have no such locale.
    expect(localeFor('linux', { LC_CTYPE: 'UTF-8' })).toEqual({
      LC_CTYPE: 'C.UTF-8',
      LANG: 'C.UTF-8',
    });
  });

  it.each(COMBINATIONS)(
    'leaves LC_ALL=$LC_ALL LC_CTYPE=$LC_CTYPE LANG=$LANG alone on Windows',
    (input) => {
      expect(localeFor('win32', input)).toEqual(defined(input));
    }
  );
});

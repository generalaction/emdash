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

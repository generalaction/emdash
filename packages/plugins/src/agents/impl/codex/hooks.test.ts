import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import type { PluginFs } from '@emdash/core/services/agent-plugins/api/plugins';
import {
  type HookCommandOptions,
  makeHookPostCommand,
  makeNotificationHookCommand,
} from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import { parse as parseToml } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { withDecodedHookScripts } from '../../testing/decode-hook-text';
import { CODEX_CONFIG_PATH, CODEX_LEGACY_HOOKS_PATH, buildCodexHookConfig } from './hooks';

function createMemoryFs(initial: Record<string, string> = {}): PluginFs & {
  files: Map<string, string>;
} {
  const files = new Map(Object.entries(initial));

  return {
    files,
    async read(path) {
      return files.get(path) ?? null;
    },
    async write(path, content) {
      files.set(path, content);
    },
    async delete(path) {
      files.delete(path);
    },
    async exists(path) {
      return files.has(path);
    },
    async list(path) {
      return [...files.keys()].filter((file) => file.startsWith(path));
    },
  };
}

const HOOK_ENV = {
  PATH: process.env.PATH ?? '',
  EMDASH_HOOK_PORT: '1234',
  EMDASH_HOOK_NONCE: 'nonce',
  EMDASH_PTY_ID: 'pty-1',
};

async function installedCommand(
  event: 'Stop' | 'PermissionRequest' | 'SessionStart',
  opts?: HookCommandOptions
): Promise<string> {
  const fs = createMemoryFs();
  await buildCodexHookConfig(opts).writeHooks(fs, []);
  const config = parseToml((await fs.read(CODEX_CONFIG_PATH)) ?? '') as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  return config.hooks[event][0].hooks[0].command;
}

describe('buildCodexHookConfig', () => {
  it('writes Codex hooks to config.toml and removes legacy hooks.json', async () => {
    const fs = createMemoryFs({
      [CODEX_CONFIG_PATH]: 'model = "gpt-5"\n',
      [CODEX_LEGACY_HOOKS_PATH]: JSON.stringify(
        {
          hooks: {
            Stop: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: 'curl http://127.0.0.1:$EMDASH_HOOK_PORT/hook',
                  },
                ],
              },
              {
                hooks: [{ type: 'command', command: 'echo user-stop' }],
              },
            ],
            UserPromptSubmit: [
              {
                hooks: [{ type: 'command', command: 'echo user-prompt' }],
              },
            ],
          },
        },
        null,
        2
      ),
    });
    const hooks = buildCodexHookConfig();

    await expect(hooks.writeHooks(fs, [])).resolves.toEqual([CODEX_CONFIG_PATH]);

    await expect(fs.exists(CODEX_LEGACY_HOOKS_PATH)).resolves.toBe(false);
    const config = await fs.read(CODEX_CONFIG_PATH);
    expect(config).toContain('model = "gpt-5"');
    expect(config).toContain('echo user-stop');
    expect(config).toContain('echo user-prompt');
    // Windows hook commands carry their script as base64, so decode before looking for payloads.
    const decoded = withDecodedHookScripts(config ?? '');
    expect(decoded).toContain('notification_type');
    expect(decoded).toContain('session-start');
  });

  it('keeps legacy hooks.json when writing config.toml fails', async () => {
    const legacyHooks = JSON.stringify({
      hooks: {
        Stop: [
          {
            hooks: [{ type: 'command', command: 'echo user-stop' }],
          },
        ],
      },
    });
    const fs = createMemoryFs({
      [CODEX_CONFIG_PATH]: 'model = "gpt-5"\n',
      [CODEX_LEGACY_HOOKS_PATH]: legacyHooks,
    });
    const write = fs.write.bind(fs);
    fs.write = async (path, content) => {
      if (path === CODEX_CONFIG_PATH) {
        throw new Error('permission denied');
      }
      await write(path, content);
    };
    const hooks = buildCodexHookConfig();

    await expect(hooks.writeHooks(fs, [])).rejects.toThrow('permission denied');

    await expect(fs.read(CODEX_LEGACY_HOOKS_PATH)).resolves.toBe(legacyHooks);
  });

  it('preserves Codex hook trust state while installing and deleting Emdash hooks', async () => {
    const trustKey = '/home/user/.codex/config.toml:stop:0:0';
    const fs = createMemoryFs({
      [CODEX_CONFIG_PATH]: `[hooks.state."${trustKey}"]
enabled = true
trusted_hash = "sha256:trusted"
`,
    });
    const hooks = buildCodexHookConfig();

    await expect(hooks.writeHooks(fs, [])).resolves.toEqual([CODEX_CONFIG_PATH]);
    await expect(hooks.getHooksInstalled(fs)).resolves.toBe(true);

    const installed = parseToml((await fs.read(CODEX_CONFIG_PATH)) ?? '') as {
      hooks: {
        state: Record<string, { enabled?: boolean; trusted_hash?: string }>;
      };
    };
    expect(installed.hooks.state[trustKey]).toEqual({
      enabled: true,
      trusted_hash: 'sha256:trusted',
    });

    await hooks.deleteHooks(fs);

    const deleted = parseToml((await fs.read(CODEX_CONFIG_PATH)) ?? '') as {
      hooks: {
        state: Record<string, { enabled?: boolean; trusted_hash?: string }>;
      };
    };
    expect(deleted.hooks.state[trustKey]).toEqual({
      enabled: true,
      trusted_hash: 'sha256:trusted',
    });
    expect(await hooks.getHooksInstalled(fs)).toBe(false);
  });

  it('still validates Codex event hooks after separating trust state', async () => {
    const fs = createMemoryFs({
      [CODEX_CONFIG_PATH]: `[hooks.state."config.toml:stop:0:0"]
enabled = true

[hooks.Stop]
invalid = true
`,
    });

    await expect(buildCodexHookConfig().getHooksInstalled(fs)).rejects.toThrow(
      'expected "hooks.Stop" to be an array of objects'
    );
  });

  it('builds the hook commands for the requested platform', async () => {
    for (const platform of ['win32', 'linux'] as const) {
      const opts = { platform };
      expect(await installedCommand('Stop', opts)).toBe(
        makeNotificationHookCommand('idle_prompt', opts)
      );
      expect(await installedCommand('PermissionRequest', opts)).toBe(
        makeNotificationHookCommand('permission_prompt', opts)
      );
    }
    expect(await installedCommand('SessionStart', { platform: 'win32' })).toBe(
      makeHookPostCommand('session-start', 'stdin', { platform: 'win32' })
    );
    expect(await installedCommand('SessionStart', { platform: 'linux' })).toContain(
      'X-Emdash-Event-Type: session-start'
    );
    expect(await installedCommand('SessionStart')).toBe(
      await installedCommand('SessionStart', { platform: process.platform })
    );
  });

  describe.skipIf(process.platform === 'win32')('SessionStart command', () => {
    const payload = JSON.stringify({
      session_id: 'session-1',
      cwd: `/tmp/%s "q" 'q' \\ \n é 日本`,
    });

    it.each([
      { mode: 'the first argument', args: [payload], input: 'unused stdin' },
      { mode: 'stdin', args: [], input: `${payload}\n` },
      { mode: 'stdin when the argument is empty', args: [''], input: `${payload}\n` },
    ])('posts the session JSON from $mode unchanged', async ({ args, input }) => {
      const command = await installedCommand('SessionStart');
      const result = spawnSync(
        '/bin/sh',
        ['-c', `curl() { cat; }; ${command}`, 'codex-hook', ...args],
        { encoding: 'utf8', input, env: HOOK_ENV }
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toBe(args[0] || input);
    });

    it('posts stdin larger than an argument can be when printf is not a builtin', async () => {
      const command = await installedCommand('SessionStart');
      // As in mksh. Linux limits a single argument to 128 KiB.
      const shims = 'printf() { env printf "$@"; }; curl() { cat; }; ';
      const input = JSON.stringify({ session_id: 'session-1', pad: 'x'.repeat(256 * 1024) });
      const result = spawnSync('/bin/sh', ['-c', shims + command], {
        encoding: 'utf8',
        input,
        env: HOOK_ENV,
      });

      expect(result.status).toBe(0);
      expect(result.stdout === input).toBe(true);
    });

    it.each(['EMDASH_HOOK_PORT', 'EMDASH_HOOK_NONCE', 'EMDASH_PTY_ID'])(
      'exits without waiting for stdin when %s is unset',
      async (missing) => {
        const command = await installedCommand('SessionStart');
        const child = spawn('/bin/sh', ['-c', `curl() { echo posted; }; ${command}`], {
          env: { ...HOOK_ENV, [missing]: '' },
          stdio: ['pipe', 'pipe', 'inherit'],
          timeout: 3000,
        });
        let stdout = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));

        // stdin stays open: a hook that reads it is killed by the timeout instead of exiting.
        const [code, signal] = await once(child, 'close');

        expect({ code, signal, stdout }).toEqual({ code: 0, signal: null, stdout: '' });
      }
    );

    it('succeeds when the post fails', async () => {
      const command = await installedCommand('SessionStart');
      for (const args of [[], [payload]]) {
        const result = spawnSync(
          '/bin/sh',
          ['-c', `curl() { return 7; }; ${command}`, 'codex-hook', ...args],
          { input: payload, env: HOOK_ENV }
        );
        expect(result.status).toBe(0);
      }
    });
  });

  it('deletes Emdash hooks from both current and legacy Codex hook config', async () => {
    const emdashHook = {
      hooks: [
        {
          type: 'command',
          command: 'curl http://127.0.0.1:$EMDASH_HOOK_PORT/hook',
        },
      ],
    };
    const userHook = {
      hooks: [{ type: 'command', command: 'echo user-stop' }],
    };
    const fs = createMemoryFs({
      [CODEX_CONFIG_PATH]: `[[hooks.Stop]]
hooks = [{ type = "command", command = "curl http://127.0.0.1:$EMDASH_HOOK_PORT/hook" }]

[[hooks.Stop]]
hooks = [{ type = "command", command = "echo user-toml" }]
`,
      [CODEX_LEGACY_HOOKS_PATH]: JSON.stringify({
        hooks: {
          Stop: [emdashHook, userHook],
        },
      }),
    });
    const hooks = buildCodexHookConfig();

    await hooks.deleteHooks(fs);

    const config = await fs.read(CODEX_CONFIG_PATH);
    expect(config).not.toContain('EMDASH_HOOK_PORT');
    expect(config).toContain('echo user-toml');
    const legacy = await fs.read(CODEX_LEGACY_HOOKS_PATH);
    expect(legacy).toContain('echo user-stop');
    expect(legacy).not.toContain('EMDASH_HOOK_PORT');
  });
});

import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import type { PluginFs } from '#primitives/plugin-fs/api';
import {
  backupTomlConfig,
  buildFlatJsonHookConfig,
  buildFlatTomlHookConfig,
  buildNestedJsonHookConfig,
  readJsonConfig,
  readTomlConfig,
} from './hook-config';
import { EMDASH_HOOK_VERSION_MARKER, EMDASH_MARKER, makeStdinHookCommand } from './hooks';

function configFs(content: string): PluginFs {
  return {
    read: async () => content,
    write: vi.fn(async () => {}),
    delete: async () => {},
    exists: async () => false,
    list: async () => [],
  };
}

describe('hook config parsing', () => {
  it('refuses to treat invalid JSON as an empty config', async () => {
    await expect(readJsonConfig(configFs('{ invalid'), 'settings.json')).rejects.toThrow(
      'Failed to parse settings.json'
    );
  });

  it('refuses non-object JSON roots', async () => {
    await expect(readJsonConfig(configFs('[]'), 'settings.json')).rejects.toThrow(
      'expected an object at the config root'
    );
  });

  it('refuses to treat invalid TOML as an empty config', async () => {
    await expect(readTomlConfig(configFs('invalid = ['), 'config.toml')).rejects.toThrow(
      'Failed to parse config.toml'
    );
  });

  it('does not overwrite a structurally incompatible TOML hooks field', async () => {
    const fs = configFs('hooks = "custom-command"\n');
    const hooks = buildFlatTomlHookConfig('config.toml', [{ command: 'emdash' }]);

    await expect(hooks.writeHooks(fs, [])).rejects.toThrow(
      'expected "hooks" to be an array of objects'
    );
    expect(fs.write).not.toHaveBeenCalled();
  });

  it('backs up comments after a closing triple-quoted TOML string', async () => {
    const fs = configFs('description = """value""" # keep\n');

    await backupTomlConfig(fs, 'config.toml');

    expect(fs.write).toHaveBeenCalledWith('config.toml.bak', 'description = """value""" # keep\n');
  });

  it('keeps scanning after an escaped quote in a multiline TOML string', async () => {
    const content = 'description = """value \\\""" still """ # keep\n';
    const fs = configFs(content);

    await backupTomlConfig(fs, 'config.toml');

    expect(fs.write).toHaveBeenCalledWith('config.toml.bak', content);
  });

  it('backs up comments after multiline strings with extra closing quotes', async () => {
    const content = 'basic = """say "hi""""\nliteral = \'\'\'say \'hi\'\'\'\'\n# keep\n';
    const fs = configFs(content);

    await backupTomlConfig(fs, 'config.toml');

    expect(fs.write).toHaveBeenCalledWith('config.toml.bak', content);
  });

  it('does not overwrite a structurally incompatible JSON hooks field', async () => {
    const fs = configFs('{"hooks":[]}');
    const hooks = buildFlatJsonHookConfig('hooks.json', [{ hookKey: 'Stop', command: 'emdash' }]);

    await expect(hooks.writeHooks(fs, [])).rejects.toThrow('expected "hooks" to be an object');
    expect(fs.write).not.toHaveBeenCalled();
  });
});

function memoryFs(content: string): PluginFs & { content: () => string } {
  let current = content;
  return {
    read: async () => current,
    write: async (_path, next) => {
      current = next;
    },
    delete: async () => {},
    exists: async () => true,
    list: async () => [],
    content: () => current,
  };
}

describe('nested JSON hook config upgrades', () => {
  // Hooks as Emdash installed them before they had a request timeout, under the same version.
  const windowsScript =
    `# ${EMDASH_HOOK_VERSION_MARKER} ${EMDASH_MARKER}\n` +
    "try { Invoke-WebRequest -UseBasicParsing -Method POST -Uri ('http://127.0.0.1:' + " +
    "$env:EMDASH_HOOK_PORT + '/hook') -Body $payload | Out-Null } catch { exit 0 }";
  const withoutTimeout = {
    linux: makeStdinHookCommand('stop', { platform: 'linux' }).replace(
      '-o /dev/null --connect-timeout 2 --max-time 2 ',
      ''
    ),
    win32:
      'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' +
      Buffer.from(windowsScript, 'utf16le').toString('base64'),
  };

  it.each(['linux', 'win32'] as const)(
    'replaces %s hooks that have no request timeout and keeps user hooks',
    async (platform) => {
      const entry = (command: string) => ({ hooks: [{ type: 'command', command }] });
      const userEntry = entry('curl -sf -X POST http://127.0.0.1:9999/mine');
      const oldCommand = withoutTimeout[platform];
      const command = makeStdinHookCommand('stop', { platform });
      expect(command).not.toBe(oldCommand);
      const fs = memoryFs(JSON.stringify({ hooks: { Stop: [userEntry, entry(oldCommand)] } }));
      const hooks = buildNestedJsonHookConfig('settings.json', [{ hookKey: 'Stop', command }]);

      expect(await hooks.getHooksInstalled(fs)).toBe(false);
      await hooks.writeHooks(fs, []);
      expect(JSON.parse(fs.content()).hooks.Stop).toEqual([userEntry, entry(command)]);
      expect(await hooks.getHooksInstalled(fs)).toBe(true);
    }
  );
});

describe('nested JSON hook config on Windows', () => {
  it('replaces legacy cmd.exe-wrapped entries and keeps user hooks', async () => {
    const userEntry = { hooks: [{ type: 'command', command: 'powershell.exe -File mine.ps1' }] };
    const legacyCommand =
      `cmd.exe /d /c set EMDASH_HOOK_MARKER=${EMDASH_HOOK_VERSION_MARKER} ${EMDASH_MARKER}&&` +
      'powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand AAAA';
    const legacyEntry = { hooks: [{ type: 'command', command: legacyCommand }] };
    const fs = memoryFs(JSON.stringify({ hooks: { Stop: [userEntry, legacyEntry] } }));
    const command = makeStdinHookCommand('stop', { platform: 'win32' });
    const hooks = buildNestedJsonHookConfig('settings.json', [{ hookKey: 'Stop', command }]);

    expect(await hooks.getHooksInstalled(fs)).toBe(false);
    await hooks.writeHooks(fs, []);
    expect(JSON.parse(fs.content()).hooks.Stop).toEqual([
      userEntry,
      { hooks: [{ type: 'command', command }] },
    ]);
    expect(await hooks.getHooksInstalled(fs)).toBe(true);

    await hooks.deleteHooks(fs);
    expect(JSON.parse(fs.content()).hooks.Stop).toEqual([userEntry]);
  });
});

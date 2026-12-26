import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { remote, snapshot } from '@emdash/wire/state';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostSettingsContract } from '#runtimes/host-settings/api';
import { HostSettingsRuntime } from '#runtimes/host-settings/node/runtime';
import { createHostSettingsController } from './controller';

async function eventually(assertion: () => void | Promise<void>, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await assertion();
      return;
    } catch (error) {
      if (Date.now() - started > timeoutMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

// Contract-seam tests for the host-settings runtime: get/update round-trips,
// live-model updates on out-of-band file edits, lenient handling of a broken
// file, and unknown-key preservation on update (forward compatibility).
describe('host settings contract', () => {
  let root: string;
  let settingsPath: string;
  let runtime: HostSettingsRuntime;
  let wire: TestWire<typeof hostSettingsContract>;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-settings-'));
    settingsPath = path.join(root, 'data', 'host-settings.json');
    runtime = new HostSettingsRuntime({ settingsPath });
    wire = createTestWire(hostSettingsContract, createHostSettingsController(runtime));
  });

  afterEach(async () => {
    wire.dispose();
    runtime.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function currentState() {
    const state = remote(hostSettingsContract.state, wire.client.state);
    const model = state(undefined);
    try {
      await model.states.current.refresh();
      return snapshot(model.states.current).value;
    } finally {
      await state.dispose();
    }
  }

  it('get returns empty defaults when no file exists', async () => {
    const result = await wire.client.get();
    expect(result).toEqual({ success: true, data: { settings: {}, parseError: false } });
  });

  it('update round-trips through get, the live model, and the file on disk', async () => {
    const updated = await wire.client.update({ shellSetup: 'source ~/.nvm/nvm.sh', tmux: true });
    expect(updated).toEqual({
      success: true,
      data: {
        settings: { shellSetup: 'source ~/.nvm/nvm.sh', tmux: true },
        parseError: false,
      },
    });

    const got = await wire.client.get();
    expect(got.success && got.data.settings.shellSetup).toBe('source ~/.nvm/nvm.sh');
    expect(await currentState()).toEqual({
      settings: { shellSetup: 'source ~/.nvm/nvm.sh', tmux: true },
      parseError: false,
    });

    const onDisk = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(onDisk).toEqual({ shellSetup: 'source ~/.nvm/nvm.sh', tmux: true });
  });

  it('update writes watcherExclude and round-trips through get and the file', async () => {
    const patterns = ['**/node_modules/**', '**/.cache/**'];
    const updated = await wire.client.update({ watcherExclude: patterns });
    expect(updated).toEqual({
      success: true,
      data: { settings: { watcherExclude: patterns }, parseError: false },
    });

    const got = await wire.client.get();
    expect(got).toEqual({
      success: true,
      data: { settings: { watcherExclude: patterns }, parseError: false },
    });

    const onDisk = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(onDisk).toEqual({ watcherExclude: patterns });
  });

  it('watcherExclude keeps an empty array distinct from unset (null clears)', async () => {
    await wire.client.update({ watcherExclude: [] });
    const afterEmpty = await wire.client.get();
    expect(afterEmpty).toEqual({
      success: true,
      data: { settings: { watcherExclude: [] }, parseError: false },
    });

    await wire.client.update({ watcherExclude: null });
    const afterClear = await wire.client.get();
    expect(afterClear).toEqual({
      success: true,
      data: { settings: {}, parseError: false },
    });
  });

  it('null clears a field; absent fields stay untouched', async () => {
    await wire.client.update({ shellSetup: 'setup', worktreeRoot: '/worktrees', tmux: false });
    const result = await wire.client.update({ shellSetup: null });
    expect(result).toEqual({
      success: true,
      data: { settings: { worktreeRoot: '/worktrees', tmux: false }, parseError: false },
    });
  });

  it('preserves unknown keys in the file across updates', async () => {
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ shellSetup: 'old', futureSetting: { nested: 1 } }),
      'utf8'
    );

    const result = await wire.client.update({ shellSetup: 'new' });
    expect(result.success).toBe(true);

    const onDisk = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(onDisk).toEqual({ shellSetup: 'new', futureSetting: { nested: 1 } });
  });

  it('keeps agentEnvPassthrough in the file without exposing it to clients', async () => {
    const names = ['LINEAR_PAT'];
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({ agentEnvPassthrough: names }), 'utf8');

    // A client that saves other settings cannot see, change or drop the host-local key.
    const input = { tmux: true, agentEnvPassthrough: ['OTHER_TOKEN'] };
    expect(await wire.client.update(input)).toEqual({
      success: true,
      data: { settings: { tmux: true }, parseError: false },
    });
    expect(await wire.client.get()).toEqual({
      success: true,
      data: { settings: { tmux: true }, parseError: false },
    });
    expect(await currentState()).toEqual({ settings: { tmux: true }, parseError: false });

    const onDisk = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(onDisk).toEqual({ agentEnvPassthrough: names, tmux: true });
  });

  it('an out-of-band file edit shows up in the live model without a verb call', async () => {
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({ worktreeRoot: '/external' }), 'utf8');

    await eventually(async () => {
      expect(await currentState()).toEqual({
        settings: { worktreeRoot: '/external' },
        parseError: false,
      });
    });
  });

  it('a present-but-broken file degrades to defaults with parseError set', async () => {
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, '{not json', 'utf8');

    await eventually(async () => {
      expect(await currentState()).toEqual({ settings: {}, parseError: true });
    });

    // An update keeps the broken file aside instead of discarding it (#3600).
    const result = await wire.client.update({ tmux: true });
    expect(result).toEqual({
      success: true,
      data: { settings: { tmux: true }, parseError: true },
    });
  });

  async function keptAsideFiles(): Promise<string[]> {
    const names = await fs.readdir(path.dirname(settingsPath));
    return names.filter((name) => name.startsWith('host-settings.json.unparsable-'));
  }

  it('keeps an unparsable file aside once and keeps warning until valid settings are saved', async () => {
    const broken =
      '{"shellSetup": "source ~/.nvm/nvm.sh", "worktreeRoot": "/custom", "tmux": true,}';
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, broken, 'utf8');

    const result = await wire.client.update({ tmux: false });
    expect(result).toEqual({
      success: true,
      data: { settings: { tmux: false }, parseError: true },
    });
    const [keptAside] = await keptAsideFiles();
    expect(keptAside).toBeDefined();
    const keptAt = path.join(path.dirname(settingsPath), keptAside!);
    expect(await fs.readFile(keptAt, 'utf8')).toBe(broken);
    expect(JSON.parse(await fs.readFile(settingsPath, 'utf8'))).toEqual({
      unparsableFileKeptAt: keptAt,
      tmux: false,
    });

    // Later updates (e.g. "Sync local settings" on attach) neither copy again nor clear it.
    await wire.client.update({ watcherExclude: ['**/dist/**'] });
    expect(await keptAsideFiles()).toEqual([keptAside]);
    const after = await wire.client.get();
    expect(after.success && after.data.parseError).toBe(true);

    // The user saves valid settings: the running runtime clears the warning.
    await fs.writeFile(settingsPath, JSON.stringify({ worktreeRoot: '/custom', tmux: false }));
    await eventually(async () => {
      expect(await currentState()).toEqual({
        settings: { worktreeRoot: '/custom', tmux: false },
        parseError: false,
      });
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'does not leave a kept-aside copy behind when the save fails',
    async () => {
      // The link is in a writable directory (where the copy goes); its target's is read-only.
      const locked = path.join(root, 'locked');
      await fs.mkdir(locked);
      await fs.writeFile(path.join(locked, 'settings.json'), '{"tmux": true,}');
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.symlink(path.join(locked, 'settings.json'), settingsPath);
      await fs.chmod(locked, 0o500);
      try {
        const result = await wire.client.update({ tmux: false });
        expect(result.success).toBe(false);
        expect(await keptAsideFiles()).toEqual([]);
        expect(await fs.readFile(settingsPath, 'utf8')).toBe('{"tmux": true,}');
      } finally {
        await fs.chmod(locked, 0o700);
      }
    }
  );

  it.skipIf(process.platform === 'win32').each([
    ['0600', 0o600],
    ['0640', 0o640],
    ['0644', 0o644],
  ])(
    'keeps the mode %s of a settings file it replaces or keeps aside, under umask 022',
    async (_label, mode) => {
      const previousUmask = process.umask(0o022);
      try {
        await fs.mkdir(path.dirname(settingsPath), { recursive: true });
        await fs.writeFile(settingsPath, '{"tmux": true,}');
        await fs.chmod(settingsPath, mode);

        await wire.client.update({ tmux: false });
        const [keptAside] = await keptAsideFiles();
        const keptAt = path.join(path.dirname(settingsPath), keptAside!);
        expect((await fs.stat(keptAt)).mode & 0o777).toBe(mode);
        expect((await fs.stat(settingsPath)).mode & 0o777).toBe(mode);
      } finally {
        process.umask(previousUmask);
      }
    }
  );

  it.each([
    ['an empty file', ''],
    ['a JSON array', '[1, 2]'],
    ['JSON null', 'null'],
  ])('keeps %s aside before replacing it', async (_label, content) => {
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, content, 'utf8');

    const result = await wire.client.update({ shellSetup: 'setup' });
    expect(result.success && result.data.parseError).toBe(true);
    const [keptAside] = await keptAsideFiles();
    expect(keptAside).toBeDefined();
    const keptAt = path.join(path.dirname(settingsPath), keptAside!);
    expect(await fs.readFile(keptAt, 'utf8')).toBe(content);
  });

  it('merges into a file with values from another release without keeping it aside', async () => {
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ tmux: 'always', shellSetup: 'setup', futureSetting: [1] }),
      'utf8'
    );

    const result = await wire.client.update({ worktreeRoot: '/w' });
    expect(result.success).toBe(true);
    expect(await keptAsideFiles()).toEqual([]);
    expect(JSON.parse(await fs.readFile(settingsPath, 'utf8'))).toEqual({
      tmux: 'always',
      shellSetup: 'setup',
      futureSetting: [1],
      worktreeRoot: '/w',
    });
  });

  it('keeps the other settings of a file that starts with a byte order mark', async () => {
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, `\uFEFF${JSON.stringify({ shellSetup: 'setup' })}`, 'utf8');

    const result = await wire.client.update({ tmux: true });
    expect(result.success).toBe(true);
    expect(await keptAsideFiles()).toEqual([]);
    expect(JSON.parse(await fs.readFile(settingsPath, 'utf8'))).toEqual({
      shellSetup: 'setup',
      tmux: true,
    });
  });
});

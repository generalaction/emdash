/**
 * Properties of every provider's hook installer (hooks written into the agent's own config files),
 * for every config the user already has: their own hooks in the same structure Emdash uses, and
 * other settings beside them.
 * - installing keeps every user hook and setting, and reports the hooks as installed;
 * - installing twice leaves the same files as installing once;
 * - uninstalling gives back exactly the user's config and reports the hooks as not installed;
 * - a config file it cannot read (cut short, not an object) is never overwritten or deleted.
 *
 * The user's hooks are made from Emdash's own: every Emdash hook command in the installed config is
 * replaced by a user command, so each provider is exercised in its native layout.
 *
 * Guards (each fails with the defect put back):
 * - 336a51643e (#2833) a malformed JSON settings file was read as `{}` and overwritten by install
 */
import type { PluginFs } from '@emdash/core/services/agent-plugins/api/plugins';
import { EMDASH_MARKER } from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import fc from 'fast-check';
import { parse as parseTOML, stringify as stringifyTOML } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { pluginRegistry } from '../registry';

function memoryFs(initial: Map<string, string>) {
  const store = new Map(initial);
  const fs: PluginFs = {
    read: async (path) => store.get(path) ?? null,
    write: async (path, content) => void store.set(path, content),
    delete: async (path) => void store.delete(path),
    exists: async (path) => store.has(path),
    list: async () => [],
  };
  return { fs, store };
}

const isToml = (path: string) => path.endsWith('.toml');
const parse = (path: string, content: string): unknown =>
  isToml(path) ? parseTOML(content) : JSON.parse(content);
const serialize = (path: string, value: unknown): string =>
  isToml(path)
    ? stringifyTOML(value as Record<string, unknown>)
    : `${JSON.stringify(value, null, 2)}\n`;

const withoutBackups = (store: Map<string, string>): Map<string, string> =>
  new Map([...store].filter(([path]) => !path.endsWith('.bak')));

/** A config without empty objects and arrays: an emptied `hooks: {}` left behind is the same config. */
function withoutEmpty(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutEmpty);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .map(([key, item]) => [key, withoutEmpty(item)] as const)
      .filter(
        ([, item]) =>
          !(item && typeof item === 'object' && Object.keys(item as object).length === 0)
      );
    return Object.fromEntries(entries);
  }
  return value;
}

/**
 * Top-level keys an installer may add and deliberately keeps after uninstalling: Cursor's
 * `hooks.json` format version, and Muse's shared managed-hook settings, which other managed hooks
 * may use.
 */
const RETAINED_KEYS: Record<string, string[]> = {
  cursor: ['version'],
  muse: ['schema_version', 'managed_hooks_path', 'managed_hooks_env_vars'],
};

function withoutRetained(id: string, after: unknown, before: unknown): unknown {
  const retained = (RETAINED_KEYS[id] ?? []).filter((key) => !Object.hasOwn(before as object, key));
  return Object.fromEntries(
    Object.entries(after as object).filter(([key]) => !retained.includes(key))
  );
}

const providers = pluginRegistry
  .getAll()
  .filter((plugin) => plugin.capabilities.hooks.kind === 'config' && plugin.behavior.hooks)
  .map((plugin) => plugin.metadata.id);

/** Emdash's installed files, from an empty config. */
async function installedFiles(id: string): Promise<Map<string, string>> {
  const { fs, store } = memoryFs(new Map());
  await pluginRegistry.get(id)!.behavior.hooks!.writeHooks(fs, []);
  return store;
}

const holdsHook = (value: unknown): boolean =>
  typeof value === 'string'
    ? value.includes(EMDASH_MARKER)
    : !!value && typeof value === 'object' && Object.values(value).some(holdsHook);

/**
 * Replace every Emdash hook command with the next user command. With `marker`, every hook entry
 * (an object in a list that holds a hook) also gets a field of the user's own.
 */
function asUserHooks(
  value: unknown,
  commands: () => string,
  marker?: string,
  inList = false
): unknown {
  if (typeof value === 'string') return value.includes(EMDASH_MARKER) ? commands() : value;
  if (Array.isArray(value)) return value.map((item) => asUserHooks(item, commands, marker, true));
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).map(([key, item]) => [
      key,
      asUserHooks(item, commands, marker),
    ]);
    if (marker && inList && holdsHook(value)) entries.push(['user_kept', marker]);
    return Object.fromEntries(entries);
  }
  return value;
}

const userCommand = fc
  .stringMatching(/^[a-z][a-z0-9 ./_-]{0,30}$/)
  .filter((command) => !/emdash/i.test(command));
const word = fc.stringMatching(/^[a-z][a-z0-9_]{0,8}$/);
const userSettings = fc.dictionary(
  word.map((key) => `user_${key}`),
  fc.oneof(word, fc.integer({ min: 0, max: 1000 }), fc.boolean()),
  { maxKeys: 3 }
);

describe('hook installers', () => {
  it.each(providers)('%s installs and uninstalls around the user config', async (id) => {
    const hooks = pluginRegistry.get(id)!.behavior.hooks!;
    const installed = await installedFiles(id);
    // Files only Emdash writes (`hooks/emdash.json`, `plugins/emdash/…`) hold no user config.
    const shared = [...installed.keys()].filter((path) => !/emdash/i.test(path));

    await fc.assert(
      fc.asyncProperty(
        fc.array(userCommand, { minLength: 1, maxLength: 8 }),
        userSettings,
        fc.boolean(),
        fc.option(word, { nil: undefined }),
        async (commands, settings, withUserHooks, marker) => {
          const used: string[] = [];
          const nextCommand = () => {
            const command = `${commands[used.length % commands.length]} #${used.length}`;
            used.push(command);
            return command;
          };
          const user = new Map<string, string>();
          for (const path of shared) {
            // Muse's shared `settings.json` holds settings only; its hooks live in Emdash's file.
            const base =
              withUserHooks && id !== 'muse'
                ? (asUserHooks(parse(path, installed.get(path)!), nextCommand, marker) as object)
                : {};
            const config = { ...settings, ...base };
            if (Object.keys(config).length) user.set(path, serialize(path, config));
          }
          const { fs, store } = memoryFs(user);

          await hooks.writeHooks(fs, []);
          expect(await hooks.getHooksInstalled(fs)).toBe(true);
          const once = new Map(store);
          for (const path of user.keys()) {
            const content = store.get(path)!;
            for (const command of used) expect(content).toContain(command);
            const parsed = parse(path, content) as Record<string, unknown>;
            for (const [key, value] of Object.entries(settings)) expect(parsed[key]).toEqual(value);
          }

          await hooks.writeHooks(fs, []);
          expect(withoutBackups(store)).toEqual(withoutBackups(once));

          await hooks.deleteHooks(fs);
          expect(await hooks.getHooksInstalled(fs)).toBe(false);
          for (const [path, content] of user) {
            expect(store.has(path)).toBe(true);
            const before = parse(path, content);
            const after = withoutRetained(id, parse(path, store.get(path)!), before);
            expect(withoutEmpty(after)).toEqual(withoutEmpty(before));
          }
        }
      )
    );
  });

  /** A config file the user broke by hand: cut short, or not the format at all. */
  const malformed = fc.oneof(
    fc.constantFrom(
      '{',
      '{"hooks": [',
      '[hooks\nx = ',
      '{"a": 1,}',
      'not a config',
      '[]',
      '"x"',
      '42'
    ),
    fc.string({ minLength: 1, maxLength: 20 }).map((text) => `{${text}`)
  );

  it.each(providers)('%s never overwrites a config file it cannot read', async (id) => {
    const hooks = pluginRegistry.get(id)!.behavior.hooks!;
    const installed = await installedFiles(id);
    const shared = [...installed.keys()].filter((path) => !/emdash/i.test(path));
    if (!shared.length) return;
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...shared), malformed, async (path, content) => {
        const valid = (() => {
          try {
            const parsed = parse(path, content);
            return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
          } catch {
            return false;
          }
        })();
        fc.pre(!valid);
        const { fs, store } = memoryFs(new Map([[path, content]]));
        await hooks.writeHooks(fs, []).catch(() => undefined);
        expect(store.get(path)).toBe(content);
        await hooks.deleteHooks(fs).catch(() => undefined);
        expect(store.get(path)).toBe(content);
      })
    );
  });
});

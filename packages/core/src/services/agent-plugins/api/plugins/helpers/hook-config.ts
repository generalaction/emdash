import * as toml from 'smol-toml';
import type { PluginFs } from '#primitives/plugin-fs/api';
import { filterUserHooks } from './hooks';

export async function readJsonConfig(fs: PluginFs, path: string): Promise<Record<string, unknown>> {
  const content = await fs.read(path);
  if (!content || content.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`Failed to parse ${path}: ${String(error)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Failed to parse ${path}: expected an object at the config root`);
  }
  return parsed as Record<string, unknown>;
}

export async function writeJsonConfig(
  fs: PluginFs,
  path: string,
  config: Record<string, unknown>
): Promise<void> {
  await fs.write(path, JSON.stringify(config, null, 2) + '\n');
}

export async function readTomlConfig(fs: PluginFs, path: string): Promise<Record<string, unknown>> {
  const content = await fs.read(path);
  if (!content) return {};
  try {
    return toml.parse(content) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Failed to parse ${path}: ${String(error)}`);
  }
}

export async function writeTomlConfig(
  fs: PluginFs,
  path: string,
  config: Record<string, unknown>
): Promise<void> {
  await fs.write(path, toml.stringify(config));
}

function isConfigObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hookEntriesFromConfig(
  config: Record<string, unknown>,
  configPath: string
): Record<string, unknown>[] {
  const hooks = config.hooks;
  if (hooks === undefined) return [];
  if (!Array.isArray(hooks) || !hooks.every(isConfigObject)) {
    throw new Error(`Invalid ${configPath}: expected "hooks" to be an array of objects`);
  }
  return hooks;
}

export function hookMapFromConfig(
  config: Record<string, unknown>,
  configPath: string
): Record<string, Record<string, unknown>[]> {
  const hooks = config.hooks;
  if (hooks === undefined) return {};
  if (!isConfigObject(hooks)) {
    throw new Error(`Invalid ${configPath}: expected "hooks" to be an object`);
  }
  for (const [hookKey, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries) || !entries.every(isConfigObject)) {
      throw new Error(
        `Invalid ${configPath}: expected "hooks.${hookKey}" to be an array of objects`
      );
    }
  }
  return hooks as Record<string, Record<string, unknown>[]>;
}

export function buildNestedEntry(command: string): Record<string, unknown> {
  return { hooks: [{ type: 'command', command }] };
}

export function buildFlatEntry(command: string): Record<string, unknown> {
  return { type: 'command', command };
}

export function buildMinimalEntry(command: string): Record<string, unknown> {
  return { command };
}

type HookSpec = { hookKey: string; command: string };

type HookEntryBuilder = (command: string) => Record<string, unknown>;

function buildJsonHookConfig(
  configPath: string,
  hookSpecs: HookSpec[],
  buildEntry: HookEntryBuilder,
  extraRoot?: Record<string, unknown>
) {
  const specsByHookKey = new Map<string, HookSpec[]>();
  for (const spec of hookSpecs) {
    specsByHookKey.set(spec.hookKey, [...(specsByHookKey.get(spec.hookKey) ?? []), spec]);
  }

  const isInstalled = (hooks: Record<string, Record<string, unknown>[]>): boolean =>
    [...specsByHookKey].every(([hookKey, specs]) => {
      const serializedEntries = (hooks[hookKey] ?? []).map((entry) => JSON.stringify(entry));
      return specs.every(({ command }) =>
        serializedEntries.includes(JSON.stringify(buildEntry(command)))
      );
    });

  return {
    async writeHooks(fs: PluginFs, _hooks: unknown[]): Promise<string[]> {
      const config = await readJsonConfig(fs, configPath);
      const hooks = hookMapFromConfig(config, configPath);
      for (const [hookKey, specs] of specsByHookKey) {
        hooks[hookKey] = [
          ...filterUserHooks(hooks[hookKey] ?? []),
          ...specs.map(({ command }) => buildEntry(command)),
        ];
      }
      await writeJsonConfig(fs, configPath, { ...config, ...extraRoot, hooks });
      return [configPath];
    },
    async deleteHooks(fs: PluginFs): Promise<void> {
      const config = await readJsonConfig(fs, configPath);
      const hooks = hookMapFromConfig(config, configPath);
      for (const key of Object.keys(hooks)) hooks[key] = filterUserHooks(hooks[key]);
      await writeJsonConfig(fs, configPath, { ...config, hooks });
    },
    async getHooksInstalled(fs: PluginFs): Promise<boolean> {
      const config = await readJsonConfig(fs, configPath);
      return isInstalled(hookMapFromConfig(config, configPath));
    },
  };
}

export function buildFlatTomlHookConfig(configPath: string, entries: Record<string, unknown>[]) {
  const hasManagedEntries = (config: Record<string, unknown>): boolean => {
    const serializedEntries = hookEntriesFromConfig(config, configPath).map((entry) =>
      JSON.stringify(entry)
    );
    return entries.every((entry) => serializedEntries.includes(JSON.stringify(entry)));
  };

  return {
    async writeHooks(fs: PluginFs, _hooks: unknown[]): Promise<string[]> {
      const config = await readTomlConfig(fs, configPath);
      const userHooks = filterUserHooks(hookEntriesFromConfig(config, configPath));
      await writeTomlConfig(fs, configPath, { ...config, hooks: [...userHooks, ...entries] });
      return [configPath];
    },
    async deleteHooks(fs: PluginFs): Promise<void> {
      const config = await readTomlConfig(fs, configPath);
      await writeTomlConfig(fs, configPath, {
        ...config,
        hooks: filterUserHooks(hookEntriesFromConfig(config, configPath)),
      });
    },
    async getHooksInstalled(fs: PluginFs): Promise<boolean> {
      return hasManagedEntries(await readTomlConfig(fs, configPath));
    },
  };
}

export function buildNestedJsonHookConfig(configPath: string, hookSpecs: HookSpec[]) {
  return buildJsonHookConfig(configPath, hookSpecs, buildNestedEntry);
}

/** Optionally pass `extraRoot` to merge at the config root (e.g. Cursor's `version: 1`). */
export function buildFlatJsonHookConfig(
  configPath: string,
  hookSpecs: HookSpec[],
  extraRoot?: Record<string, unknown>
) {
  return buildJsonHookConfig(configPath, hookSpecs, buildFlatEntry, extraRoot);
}

export function buildMinimalJsonHookConfig(
  configPath: string,
  hookSpecs: HookSpec[],
  extraRoot?: Record<string, unknown>
) {
  return buildJsonHookConfig(configPath, hookSpecs, buildMinimalEntry, extraRoot);
}

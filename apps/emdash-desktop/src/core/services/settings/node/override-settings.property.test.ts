import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderCustomConfig } from '@core/primitives/app-settings/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { OverrideSettings } from './override-settings';
import { providerConfigDefaults, providerCustomConfigEntrySchema } from './provider-config-schema';

/*
 * Model-based law of provider settings overrides (the agent config dialog saves a whole
 * provider config each time):
 *
 * For every sequence of saves (any provider, any mix of set, empty and undefined fields,
 * including an env record that loses keys) and resets, reading a provider returns exactly the
 * defined fields of its latest save, and a provider whose latest save has no defined field (or
 * that was reset) has no stored entry at all.
 *
 * Guards:
 * - 4a9e3480cd (#1523) deleted agent env vars reappeared after saving, because the save was
 *   deep-merged into the previous one and undefined fields were skipped.
 * - f113ee1f0b (#1523) saving a config whose fields were all undefined stored an empty `{}`
 *   entry instead of removing the provider's entry.
 */

const store = vi.hoisted(() => new Map<string, string>());

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((column: unknown, value: unknown) => ({ column, value })),
}));

vi.mock('@core/services/app-db/node/schema', () => ({
  appSettings: { key: 'key', value: 'value' },
}));

const db = {
  select: () => ({
    from: () => ({
      where: (predicate: { value: string }) => ({
        execute: async () => {
          const value = store.get(predicate.value);
          return value === undefined ? [] : [{ key: predicate.value, value }];
        },
      }),
    }),
  }),
  insert: () => ({
    values: (row: { key: string; value: string }) => ({
      onConflictDoUpdate: () => ({
        execute: async () => {
          store.set(row.key, row.value);
        },
      }),
    }),
  }),
  delete: () => ({
    where: (predicate: { value: string }) => ({
      execute: async () => {
        store.delete(predicate.value);
      },
    }),
  }),
} as unknown as AppDb;

const PROVIDERS = ['claude', 'codex', 'pi'] as const;

type Model = Map<string, ProviderCustomConfig>;
type Real = OverrideSettings<ProviderCustomConfig>;

function definedFields(config: ProviderCustomConfig): ProviderCustomConfig {
  return Object.fromEntries(
    Object.entries(config).filter(([, value]) => value !== undefined)
  ) as ProviderCustomConfig;
}

async function check(model: Model, real: Real): Promise<void> {
  for (const id of PROVIDERS) {
    expect(await real.getItem(id)).toEqual(model.get(id));
  }
  expect(Object.keys(await real.getRawOverrides()).sort()).toEqual([...model.keys()].sort());
}

class Save implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly id: string,
    readonly config: ProviderCustomConfig
  ) {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    await real.updateItem(this.id, this.config);
    const saved = definedFields(this.config);
    if (Object.keys(saved).length === 0) model.delete(this.id);
    else model.set(this.id, saved);
    await check(model, real);
  }
  toString = () => `save ${this.id} ${JSON.stringify(this.config)}`;
}

class Reset implements fc.AsyncCommand<Model, Real> {
  constructor(readonly id: string) {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    await real.resetItem(this.id);
    model.delete(this.id);
    await check(model, real);
  }
  toString = () => `reset ${this.id}`;
}

const envName = fc.constantFrom('API_KEY', 'HTTP_PROXY', 'DEBUG', 'TOKEN');
const config: fc.Arbitrary<ProviderCustomConfig> = fc.record({
  extraArgs: fc.option(fc.constantFrom('', '--verbose', '--model x'), { nil: undefined, freq: 2 }),
  env: fc.option(fc.dictionary(envName, fc.constantFrom('', '1', 'secret')), {
    nil: undefined,
    freq: 2,
  }),
});
const provider = fc.constantFrom(...PROVIDERS);

const commands = [
  fc.tuple(provider, config).map(([id, value]) => new Save(id, value)),
  provider.map((id) => new Reset(id)),
];

describe('provider settings override properties', () => {
  it('returns exactly the latest save of every provider', async () => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 12 }), async (cmds) => {
        store.clear();
        const real = new OverrideSettings<ProviderCustomConfig>(
          db,
          'providerConfigs',
          () => providerConfigDefaults,
          providerCustomConfigEntrySchema
        );
        await fc.asyncModelRun(() => ({ model: new Map(), real }), cmds);
      })
    );
  });
});

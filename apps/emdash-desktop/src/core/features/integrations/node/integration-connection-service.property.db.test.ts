/**
 * Property test: a cancelled connection saves nothing (real SQLite registry, `main-db`).
 *
 * Law: for every sequence of verified connections for an integration (new accounts, a
 * reconnect of an earlier account, with or without an identity), each with its own API key:
 * - a connection whose caller has already cancelled stores no account, changes no stored secret
 *   and announces no change;
 * - every other connection is saved and announced exactly once;
 * - after each step, every saved account holds the key of its own latest saved connection, so
 *   saving one account never changes another account's credential.
 *
 * Guards:
 * - b674a70012 fix(integrations): save nothing when device sign-in is cancelled during the save
 *   (#3338): the cancel signal is forwarded to the account write.
 */
import type { IIntegrationAuthBehavior } from '@emdash/plugins/integrations';
import type * as Integrations from '@emdash/plugins/integrations';
import type { Logger } from '@emdash/shared/logger';
import { openRegistryFixture } from '@tooling/utils/provider-accounts';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { IntegrationAccountStore } from './integration-account-store';
import { IntegrationConnectionService } from './integration-connection-service';

// Slow property: the time limit follows agents/workflows/testing.md.
const timeoutMs = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

const { verify } = vi.hoisted(() => ({ verify: vi.fn<IIntegrationAuthBehavior['verify']>() }));
vi.mock('@emdash/plugins/integrations', async (importOriginal) => {
  const actual = await importOriginal<typeof Integrations>();
  return {
    ...actual,
    integrationPluginRegistry: {
      get: (id: string) => {
        const plugin = actual.integrationPluginRegistry.get(id);
        return plugin && { ...plugin, behavior: { auth: { ...plugin.behavior.auth, verify } } };
      },
    },
  };
});

// One registry for the file; each run uses its own user names, so runs never share accounts.
let fixture: Awaited<ReturnType<typeof openRegistryFixture>>;
let runs = 0;
beforeAll(async () => {
  fixture = await openRegistryFixture();
});
afterAll(() => fixture?.close());

type Model = {
  accounts: Map<string, string>; // user -> accountId
  keys: Map<string, string>; // accountId -> API key of its latest saved connection
  announced: number;
};
type Real = {
  service: IntegrationConnectionService;
  announced: () => number;
  run: number;
  nextKey: (token: string) => string;
};

/** Every stored secret, by reference. */
const secrets = () => new Map(fixture.secretStore.secrets);

class Connect implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly user: string,
    readonly reconnect: boolean,
    readonly cancelled: boolean,
    readonly token: string
  ) {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    const before = await fixture.registry.listAccounts('linear');
    const secretsBefore = secrets();
    // Distinct within a run: the generated token plus the command's position.
    const apiKey = real.nextKey(this.token);
    const controller = new AbortController();
    if (this.cancelled) controller.abort();
    const accountId = this.reconnect ? model.accounts.get(this.user) : undefined;
    const result = await real.service.connectVerified(
      'linear',
      {
        connected: true,
        account: {
          id: `org:${this.user}-${real.run}`,
          login: `${this.user}-${real.run}`,
          host: 'linear.app',
        },
        displayName: this.user,
        credentials: { apiKey },
      },
      { ...(accountId ? { accountId } : {}), signal: controller.signal }
    );
    const after = await fixture.registry.listAccounts('linear');
    if (this.cancelled) {
      expect(result.success).toBe(false);
      expect(after).toEqual(before);
      expect(secrets()).toEqual(secretsBefore);
    } else {
      expect(result.success).toBe(true);
      if (result.success) {
        model.accounts.set(this.user, result.accountId);
        model.keys.set(result.accountId, apiKey);
      }
      model.announced += 1;
    }
    // One account per connected user, and one announcement per saved connection.
    expect(after.map((a) => a.accountId).sort()).toEqual([...model.accounts.values()].sort());
    expect(real.announced()).toBe(model.announced);
    // Each account holds its own latest key, and no secret is stored for anything else.
    for (const [accountId, key] of model.keys) {
      const stored = await fixture.registry.resolveSecret('linear', accountId);
      expect(stored === null ? null : JSON.parse(stored)).toEqual({ apiKey: key });
    }
    expect(fixture.secretStore.secrets.size).toBe(model.keys.size);
  }
  toString = () =>
    `connect(${this.user}${this.reconnect ? ', reconnect' : ''}${this.cancelled ? ', cancelled' : ''})`;
}

const commands = [
  fc
    .tuple(
      fc.constantFrom('ada', 'bob'),
      fc.boolean(),
      fc.boolean(),
      fc.stringMatching(/^[a-z0-9]{1,6}$/)
    )
    .map(([user, reconnect, cancelled, token]) => new Connect(user, reconnect, cancelled, token)),
];

describe('IntegrationConnectionService.connectVerified', () => {
  it(
    'saves and announces exactly the connections that were not cancelled',
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.commands(commands, { maxCommands: 6 }), async (cmds) => {
          const run = runs++;
          let keys = 0;
          try {
            const accountsChanged = vi.fn();
            const service = new IntegrationConnectionService(
              fixture.registry,
              new IntegrationAccountStore(fixture.registry, async () => {}),
              { capture: vi.fn() },
              { error: vi.fn(), warn: vi.fn() } as unknown as Logger,
              accountsChanged
            );
            await fc.asyncModelRun(
              () => ({
                model: { accounts: new Map(), keys: new Map(), announced: 0 },
                real: {
                  service,
                  announced: () => accountsChanged.mock.calls.length,
                  run,
                  nextKey: (token) => `lin-${token}-${keys++}`,
                },
              }),
              cmds
            );
          } finally {
            // Each attempt starts from an empty registry and an empty secret store.
            for (const account of await fixture.registry.listAccounts('linear')) {
              await fixture.registry.removeAccount('linear', account.accountId);
            }
            fixture.secretStore.secrets.clear();
          }
        }),
        { interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );
});

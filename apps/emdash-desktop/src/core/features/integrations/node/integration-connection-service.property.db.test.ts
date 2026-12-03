/**
 * Property test: a cancelled connection saves nothing (real SQLite registry, `main-db`).
 *
 * Law: for every sequence of verified connections for an integration (new accounts, a
 * reconnect of an earlier account, with or without an identity), a connection whose caller has
 * already cancelled stores no account and no credentials and announces no change, while every
 * other connection is saved and announced exactly once.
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

type Model = { accounts: Map<string, string>; announced: number }; // user -> accountId
type Real = { service: IntegrationConnectionService; announced: () => number; run: number };

class Connect implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly user: string,
    readonly reconnect: boolean,
    readonly cancelled: boolean
  ) {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    const before = await fixture.registry.listAccounts('linear');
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
        credentials: { apiKey: `key-${this.user}` },
      },
      { ...(accountId ? { accountId } : {}), signal: controller.signal }
    );
    const after = await fixture.registry.listAccounts('linear');
    if (this.cancelled) {
      expect(result.success).toBe(false);
      expect(after).toEqual(before);
    } else {
      expect(result.success).toBe(true);
      if (result.success) model.accounts.set(this.user, result.accountId);
      model.announced += 1;
    }
    // One account per connected user, and one announcement per saved connection.
    expect(after.map((a) => a.accountId).sort()).toEqual([...model.accounts.values()].sort());
    expect(real.announced()).toBe(model.announced);
  }
  toString = () =>
    `connect(${this.user}${this.reconnect ? ', reconnect' : ''}${this.cancelled ? ', cancelled' : ''})`;
}

const commands = [
  fc
    .tuple(fc.constantFrom('ada', 'bob', 'cy'), fc.boolean(), fc.boolean())
    .map(([user, reconnect, cancelled]) => new Connect(user, reconnect, cancelled)),
];

describe('IntegrationConnectionService.connectVerified', () => {
  it(
    'saves and announces exactly the connections that were not cancelled',
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.commands(commands, { maxCommands: 4 }), async (cmds) => {
          const run = runs++;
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
                model: { accounts: new Map(), announced: 0 },
                real: { service, announced: () => accountsChanged.mock.calls.length, run },
              }),
              cmds
            );
          } finally {
            // Each attempt starts from an empty registry.
            for (const account of await fixture.registry.listAccounts('linear')) {
              await fixture.registry.removeAccount('linear', account.accountId);
            }
          }
        }),
        { interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );
});

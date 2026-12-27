import { hostRef } from '@emdash/core/primitives/host/api';
import type { ConversationRecord } from '@emdash/core/runtimes/conversations/api';
import { err, ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { deleteConversation } from '@core/features/conversations/node/deleteConversation';
import { createConversationDeletionSweepKind } from '@core/features/conversations/node/sweep/conversation-deletion-sweep';
import { applyConversationSnapshot } from '@core/features/conversations/node/sync/apply-conversation-snapshot';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import * as schema from '@core/services/app-db/node/schema';
import { referenceApplyConversationSnapshot } from './reference-conversation-snapshot.test-helper';

const LOCAL_HOST = { location: 'local', sshConnectionId: null } as const;

function hostRecord(
  overrides: Partial<ConversationRecord> & { conversationId: string }
): ConversationRecord {
  return {
    provider: 'claude',
    type: 'acp',
    cwd: '/repo/worktree',
    workspacePath: '/repo/worktree',
    idRegime: 'emdash-chosen',
    createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
    title: 'Host truth',
    config: { version: '1', type: 'acp' },
    providerSessionId: null,
    providerSessionIdObservedAt: null,
    lastSessionActivityAt: null,
    lastSpawnedAt: null,
    lastResumeOutcome: 'never-resumed',
    updatedAt: Date.parse('2026-01-02T00:00:00.000Z'),
    ...overrides,
  };
}

describe('desktop conversation mirror', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });

  afterEach(() => {
    fixture.close();
  });

  function seedTask(projectId: string, taskId: string): void {
    fixture.sqlite
      .prepare(`INSERT INTO projects (id, name) VALUES (?, ?)`)
      .run(projectId, `project-${projectId}`);
    fixture.sqlite
      .prepare(`INSERT INTO tasks (id, project_id, name, status) VALUES (?, ?, ?, 'running')`)
      .run(taskId, projectId, `task-${taskId}`);
  }

  describe('against the original transaction', () => {
    let oracle: typeof fixture;
    let db: typeof fixture.db;
    const updates: string[] = [];
    const remote = { location: 'remote', sshConnectionId: 'host' } as const;
    const local = LOCAL_HOST;
    const tick = Date.UTC(2026, 1, 1);
    const record = (id: string, patch: Partial<ConversationRecord> = {}) =>
      hostRecord({ conversationId: id, ...patch });

    beforeEach(async () => {
      oracle = await openFixture('empty');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(tick);
      db = drizzle(fixture.sqlite, {
        schema,
        logger: {
          logQuery: (q) => {
            if (/^update "conversations"/i.test(q)) updates.push(q);
          },
        },
      });
      seedProjects();
    });

    afterEach(() => {
      vi.useRealTimers();
      oracle.close();
    });

    async function deliver(host: typeof local | typeof remote, ...entries: ConversationRecord[]) {
      updates.length = 0;
      // Include duplicate embedded ids under different keys: the old apply visits in value order.
      const records = Object.fromEntries(entries.map((r, i) => [`key-${i}`, r]));
      const input = { host, records };
      const poke = vi.spyOn(appDbPokes.conversations, 'poke');
      try {
        const result = await applyConversationSnapshot({ ...input, db });
        const actual = poke.mock.calls.slice();
        poke.mockClear();
        expect(result).toEqual(
          await referenceApplyConversationSnapshot({ ...input, db: oracle.db })
        );
        expect(poke.mock.calls).toEqual([[{}]]);
        expect(actual).toEqual(poke.mock.calls);
        const query = 'SELECT * FROM conversations ORDER BY id';
        expect(fixture.sqlite.prepare(query).all()).toEqual(oracle.sqlite.prepare(query).all());
        return result;
      } finally {
        poke.mockRestore();
      }
    }

    function seedProjects() {
      for (const f of [fixture, oracle]) {
        f.sqlite.exec(`
          INSERT INTO ssh_connections (id,name,host,username) VALUES ('host','Host','test','dev');
          INSERT INTO projects (id,name) VALUES ('p','Project');
          INSERT INTO tasks (id,project_id,name,status) VALUES ('t','p','Task','running');
        `);
      }
    }

    function annotate() {
      for (const f of [fixture, oracle]) {
        createConversationRegistry(f.db).annotate('a', {
          taskId: 't',
          projectId: 'p',
          agentStatusSeen: 0,
          isInitialConversation: true,
        });
      }
    }

    function expectOneRefresh() {
      // The clock is fixed: the one individual observation refresh must be the only update.
      expect(updates).toHaveLength(1);
      expect(updates[0]).toContain('"title" = ?');
    }

    it.each([
      ['title', { title: 'renamed' }],
      ['provider', { provider: 'codex' }],
      ['type', { type: 'pty' }],
      ['config', { config: { version: '1', type: 'acp', model: 'new' } }],
      ['cwd', { cwd: '/moved' }],
      ['workspacePath', { workspacePath: '/other' }],
      ['providerSessionId', { providerSessionId: 'session' }],
      ['idRegime', { idRegime: 'provider-minted' }],
      ['lastSessionActivityAt', { lastSessionActivityAt: tick }],
      ['createdAt', { createdAt: tick }],
      ['updatedAt', { updatedAt: tick }],
    ] satisfies [string, Partial<ConversationRecord>][])(
      'refreshes only %s',
      async (_name, patch) => {
        await deliver(local, record('a'));
        await deliver(local, record('a', patch));
        expectOneRefresh();
      }
    );

    it.each([
      // The legacy case decodes to the incoming config; compare the stored bytes, not the DTO.
      [
        'legacy raw config',
        '{"model":"legacy"}',
        { type: 'pty', config: { version: '1', type: 'pty', model: 'legacy' } },
      ],
      ['reversed key order', '{"type":"acp","version":"1"}'],
      ['SQL NULL', null],
      ['a null field absent from the delivery', '{"version":"1","type":"acp","model":null}'],
    ] satisfies [string, string | null, Partial<ConversationRecord>?][])(
      'refreshes config with %s in storage',
      async (_name, stored, patch?: Partial<ConversationRecord>) => {
        const a = record('a', patch);
        await deliver(local, a);
        for (const f of [fixture, oracle]) {
          f.sqlite.prepare('UPDATE conversations SET config=? WHERE id=?').run(stored, 'a');
        }
        await deliver(local, a);
        expectOneRefresh();
        expect(fixture.sqlite.prepare('SELECT config FROM conversations').pluck().get()).toBe(
          JSON.stringify(a.config)
        );
      }
    );

    it('refreshes only observedStatus from missing to present', async () => {
      const a = record('a');
      await deliver(local, a);
      annotate();
      await deliver(local);
      expect(createConversationRegistry(db).getLive('a')?.observedStatus).toBe('missing');
      await deliver(local, a);
      expectOneRefresh();
    });

    it('preserves intervening annotations and skips both same-clock replays', async () => {
      const a = record('a');
      await deliver(local, a);
      annotate();
      await deliver(local, a);
      expect(updates).toHaveLength(0);
      expect(createConversationRegistry(db).getLive('a')).toMatchObject({
        taskId: 't',
        projectId: 'p',
        agentStatusSeen: 0,
        isInitialConversation: true,
      });
      await deliver(local);
      expect(await deliver(local)).toMatchObject({ markedMissing: 1 });
      expect(updates).toHaveLength(0);
    });

    it('refreshes a fresh registration with identical fields and null observed status', async () => {
      const a = record('a');
      for (const f of [fixture, oracle]) {
        const row = createConversationRegistry(f.db).register({
          id: 'a',
          title: a.title,
          provider: a.provider,
          type: a.type,
          config: { version: '1', type: 'acp' },
          cwd: a.cwd,
          workspacePath: a.workspacePath,
          idRegime: a.idRegime,
          createdAt: new Date(a.createdAt).toISOString(),
          updatedAt: new Date(a.updatedAt).toISOString(),
          ...local,
        });
        expect(row.observedStatus).toBeNull();
      }
      await deliver(local, a);
      expectOneRefresh();
      expect(createConversationRegistry(db).getLive('a')).toMatchObject({
        origin: 'registered',
        observedStatus: 'present',
      });
    });

    it('retains a missing annotated row with corrupt deletion-tombstone text', async () => {
      await deliver(local, record('a'));
      annotate();
      for (const f of [fixture, oracle]) {
        f.sqlite.exec("UPDATE conversations SET deletion_tombstone='not-json' WHERE id='a'");
      }
      expect(await deliver(local)).toMatchObject({ markedMissing: 1, purgedTombstones: 0 });
      expect(
        fixture.sqlite.prepare('SELECT deletion_tombstone FROM conversations').pluck().get()
      ).toBe('not-json');
    });

    it.each(['duplicate embedded id', 'other host'])(
      'refreshes a linked record on a provider change: %s',
      async (source) => {
        const a = record('a');
        await deliver(local, a);
        annotate();
        const changed = { ...a, provider: 'codex' };
        const host = source === 'other host' ? remote : local;
        if (host === remote) await deliver(host, changed);
        else await deliver(host, a, changed); // First occurrence exactly matches storage.
        expectOneRefresh();
        expect(createConversationRegistry(db).getLive('a')).toMatchObject({
          ...host,
          provider: 'codex',
          taskId: 't',
        });
      }
    );

    it.each(['connected client', 'disconnected client', 'host'])(
      'matches the original rows through deletion by the %s and subsequent deliveries',
      async (source) => {
        const a = record('a');
        await deliver(remote, a);
        annotate();
        let reachable = source !== 'disconnected client';
        const removeHostRecord = vi.fn(async () => ok(undefined));
        const runtimes = {
          client: async () =>
            reachable
              ? ok({
                  acp: { terminate: async () => {} },
                  tuiAgents: { delete: async () => {} },
                  terminals: { killTmuxSessions: async () => {} },
                  conversations: { delete: removeHostRecord },
                })
              : err({ type: 'host-unreachable', message: 'disconnected' }),
        };
        if (source !== 'host') {
          for (const f of [fixture, oracle]) {
            await deleteConversation(f.db, runtimes, 'p', 't', 'a', { capture: vi.fn() });
          }
        }
        if (!reachable) {
          expect(removeHostRecord).not.toHaveBeenCalled();
          reachable = true;
          expect(await deliver(remote, a)).toMatchObject({ refreshed: 1 });
          expect(await deliver(remote, a)).toMatchObject({ refreshed: 1 });
          for (const f of [fixture, oracle]) {
            const sweep = createConversationDeletionSweepKind({ db: f.db, runtimes });
            expect(await sweep.executeRemoval(hostRef('remote', 'host'), 'a')).toBe('ok');
          }
        }
        expect(removeHostRecord).toHaveBeenCalledTimes(source === 'host' ? 0 : 2);
        expect(await deliver(remote)).toMatchObject({
          purgedTombstones: source === 'disconnected client' ? 1 : 0,
          markedMissing: source === 'host' ? 1 : 0,
        });
        // A missing linked row can re-home; adoption must not revive an untracked linked ID.
        const replay = await deliver(local, { ...a, provider: 'codex' });
        expect(replay.adopted).toBe(source === 'host' ? 0 : 1);
        expect(createConversationRegistry(db).getLive('a')?.provider).toBe(
          source === 'host' ? 'codex' : undefined
        );
      }
    );

    it('matches after every delivery and local race across a sequence', async () => {
      const next = (...args: Parameters<typeof deliver>) => {
        vi.setSystemTime(Date.now() + 1);
        return deliver(...args);
      };
      const a = record('a'),
        b = record('b'),
        c = record('c');
      await next(local, a, b);
      await next(local, a, b);
      await next(local, { ...a, title: 'renamed' }, b);
      await next(local, { ...a, title: 'again' }, { ...b, lastSessionActivityAt: tick }, c);
      for (const f of [fixture, oracle]) {
        const registry = createConversationRegistry(f.db);
        registry.register({
          id: 'a',
          title: 'competing registration',
          taskId: 't',
          projectId: 'p',
          location: 'local',
          agentStatusSeen: 0,
        });
        registry.tombstone('b', { version: '1', targetRecordId: 'b', tombstonedAt: tick });
      }
      await next(local, a, b, c);
      await next(remote, a);
      await next(local, c); // sweep b; a now belongs to the remote host
      await next(local, a, b); // last-observed host wins; untracked b must not revive
      await next(local); // a (annotated) remains visible-missing
      await next(local);
      await next(local, a, { ...a, title: 'second occurrence' }, c);
      for (const f of [fixture, oracle]) {
        createConversationRegistry(f.db).purge(['b']);
        // Raw config matters: the read adapter may normalize legacy or unknown fields.
        f.sqlite
          .prepare('UPDATE conversations SET config=? WHERE id=?')
          .run('{"model":"legacy"}', 'a');
      }
      await next(
        local,
        record('a', {
          provider: 'codex',
          type: 'pty',
          config: { version: '1', type: 'pty', extra: true },
          cwd: '/moved',
          workspacePath: '/other',
          providerSessionId: 'pid',
          idRegime: 'provider-minted',
          lastSessionActivityAt: tick,
          createdAt: tick,
          updatedAt: tick,
        }),
        b
      );
    });
  });

  it('rolls back earlier changes and does not invalidate on failure; retry converges', async () => {
    seedTask('one', 't');
    const records = {
      a: hostRecord({ conversationId: 'a' }),
      b: hostRecord({ conversationId: 'b' }),
    };
    const apply = () => applyConversationSnapshot({ db: fixture.db, host: LOCAL_HOST, records });
    await apply();
    const registry = createConversationRegistry(fixture.db);
    registry.annotate('a', { projectId: 'one', taskId: 't' });
    const before = fixture.sqlite.prepare('select * from conversations order by id').all();
    fixture.sqlite.exec(`CREATE TEMP TRIGGER fail_second BEFORE UPDATE OF title ON conversations
      WHEN NEW.id='b' BEGIN SELECT RAISE(ABORT,'test failure'); END`);
    const poke = vi.spyOn(appDbPokes.conversations, 'poke');
    try {
      records.a.provider = 'codex';
      records.b.title = 'new';
      await expect(apply()).rejects.toThrow('test failure');
      expect(fixture.sqlite.prepare('select * from conversations order by id').all()).toEqual(
        before
      );
      expect(poke).not.toHaveBeenCalled();
      fixture.sqlite.exec('DROP TRIGGER fail_second');
      await apply();
      expect(registry.getLive('a')?.provider).toBe('codex');
      expect(registry.getLive('b')?.title).toBe('new');
      expect(poke.mock.calls).toEqual([[{}]]);
    } finally {
      poke.mockRestore();
    }
  });

  it('uses a single stamp statement on replay, plus one row refresh for one changed record', async () => {
    const statements: string[] = [];
    const db = drizzle(fixture.sqlite, {
      schema,
      logger: { logQuery: (query) => statements.push(query) },
    });
    const records = Object.fromEntries(
      ['a', 'b', 'c'].map((id) => [id, hostRecord({ conversationId: id })])
    );
    const apply = (observedAt: string) =>
      applyConversationSnapshot({ db, records, host: LOCAL_HOST, observedAt });
    await apply('first');
    const updates = () => statements.filter((s) => /^update "conversations"/i.test(s));
    statements.length = 0;
    await apply('second');
    expect(updates()).toHaveLength(1);
    expect(updates()[0]).toMatch(/set "last_observed_at" = \? where/i);
    records.b = { ...records.b!, title: 'changed' };
    statements.length = 0;
    await apply('third');
    expect(updates()).toHaveLength(2);
    expect(updates().filter((s) => /"title" = \?/.test(s))).toHaveLength(1);
    expect(
      fixture.sqlite.prepare('SELECT DISTINCT last_observed_at FROM conversations').pluck().all()
    ).toEqual(['third']);
  });
});

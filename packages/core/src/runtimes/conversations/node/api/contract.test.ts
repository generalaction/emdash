import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ManualClock } from '@emdash/shared/testing';
import { remote, snapshot } from '@emdash/wire/state';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
import { conversationsContract } from '#runtimes/conversations/api';
import {
  conversationsStore,
  type ConversationsDb,
} from '#runtimes/conversations/node/persistence/store';
import { ConversationsRuntime } from '#runtimes/conversations/node/runtime';
import { LocalAttachmentStore } from '#services/attachments/node/local-attachment-store';
import { createConversationsController } from './controller';

// Contract-seam tests for the host conversation index (spec §3–4), against real SQLite
// in a temp dir. Property statements under test (spec §9):
//
// - conv.identity: a conversation's `id` is minted once at creation, never changes, and is
//   never reused. Any provider handle the record holds is a last-observed pointer under an
//   explicit id regime, not the identity.
// - conv.sole-writer: exactly one host component writes the conversation index. These tests
//   drive every mutation through the wire contract — the only client-facing write path.
// - conv.records-only: everything the index knows arrives through its feeders; nothing here
//   reads, enumerates, or parses provider session storage.

const baseCreate = {
  conversationId: 'conv-1',
  provider: 'claude-code',
  type: 'acp' as const,
  cwd: '/work/repo',
  workspacePath: '/work/repo',
  idRegime: 'provider-minted' as const,
  createdAt: 1_000,
  title: 'First conversation',
  config: { model: 'sonnet' },
};

describe('conversations contract', () => {
  let handle: TempStoreHandle<ConversationsDb>;
  let clock: ManualClock;
  let runtime: ConversationsRuntime;
  let wire: TestWire<typeof conversationsContract>;

  beforeEach(async () => {
    handle = await conversationsStore.openTemp();
    clock = new ManualClock(10_000);
    runtime = new ConversationsRuntime({
      handle,
      clock,
      attachments: new LocalAttachmentStore(path.join(path.dirname(handle.path), 'attachments')),
    });
    wire = createTestWire(conversationsContract, createConversationsController(runtime));
  });

  afterEach(() => {
    wire.dispose();
    runtime.dispose();
    handle.close();
  });

  it('create registers a durable record and the records model lists it', async () => {
    const created = await wire.client.create(baseCreate);
    expect(created).toEqual({
      success: true,
      data: {
        ...baseCreate,
        providerSessionId: null,
        providerSessionIdObservedAt: null,
        lastSessionActivityAt: null,
        lastSpawnedAt: null,
        lastResumeOutcome: 'never-resumed',
        updatedAt: 10_000,
      },
    });

    const records = remote(conversationsContract.records, wire.client.records);
    const model = records(undefined);
    try {
      await model.states.list.refresh();
      expect(snapshot(model.states.list).value).toMatchObject({
        'conv-1': { conversationId: 'conv-1', title: 'First conversation' },
      });
    } finally {
      await records.dispose();
    }
  });

  it('replaying create with identical immutable fields is a no-op success (conv.identity)', async () => {
    const first = await wire.client.create(baseCreate);
    expect(first.success).toBe(true);

    await clock.advanceTo(20_000);
    // Replay carries different client-editable fields; the no-op returns the existing
    // record untouched — the id is never reused for different content.
    const replay = await wire.client.create({
      ...baseCreate,
      title: 'Replayed title',
      config: { model: 'other' },
    });
    expect(replay).toEqual(first);
  });

  it('create with mismatched immutable fields is an error (conv.identity)', async () => {
    await wire.client.create(baseCreate);

    const mismatch = await wire.client.create({
      ...baseCreate,
      cwd: '/work/elsewhere',
      createdAt: 2_000,
    });
    expect(mismatch.success).toBe(false);
    if (mismatch.success) throw new Error('expected error');
    expect(mismatch.error).toMatchObject({
      type: 'immutable-field-mismatch',
      conversationId: 'conv-1',
      fields: ['cwd', 'createdAt'],
    });

    // The stored record is untouched by the failed replay.
    const records = remote(conversationsContract.records, wire.client.records);
    const model = records(undefined);
    try {
      await model.states.list.refresh();
      expect(snapshot(model.states.list).value?.['conv-1']).toMatchObject({
        cwd: '/work/repo',
        createdAt: 1_000,
      });
    } finally {
      await records.dispose();
    }
  });

  it('rename mutates only the title, last-write-wins', async () => {
    await wire.client.create(baseCreate);

    await clock.advanceTo(20_000);
    const renamed = await wire.client.rename({ conversationId: 'conv-1', title: 'Renamed' });
    expect(renamed).toEqual({
      success: true,
      data: {
        ...baseCreate,
        title: 'Renamed',
        providerSessionId: null,
        providerSessionIdObservedAt: null,
        lastSessionActivityAt: null,
        lastSpawnedAt: null,
        lastResumeOutcome: 'never-resumed',
        updatedAt: 20_000,
      },
    });

    await clock.advanceTo(30_000);
    const renamedAgain = await wire.client.rename({
      conversationId: 'conv-1',
      title: 'Renamed again',
    });
    expect(renamedAgain.success).toBe(true);
    if (!renamedAgain.success) throw new Error('expected success');
    expect(renamedAgain.data.title).toBe('Renamed again');
    expect(renamedAgain.data.updatedAt).toBe(30_000);
  });

  it.each(['before send', 'during generation'])(
    'keeps an explicit ACP name %s across provider titles',
    async (order) => {
      const { conversationId } = baseCreate;
      await wire.client.create(baseCreate);
      const peer = createTestWire(conversationsContract, createConversationsController(runtime));
      try {
        if (order === 'during generation') {
          await peer.client.reports.sessionStarted({
            conversationId,
            providerSessionId: 'session',
            resumeOutcome: null,
          });
        }
        const manual = await wire.client.rename({
          conversationId,
          title: 'Amber',
          source: 'manual',
        });
        expect(manual.success).toBe(true);
        await clock.advanceTo(20_000);
        const changes = () =>
          handle.connection.get<{ n: number }>('SELECT total_changes() AS n')?.n;
        const before = changes();
        const later = await peer.client.rename({
          conversationId,
          title: 'Maple',
          source: 'provider',
        });
        expect(later).toEqual(manual);
        expect(changes()).toBe(before);
        await peer.client.create({ ...baseCreate, conversationId: 'other' });
        expect(
          await peer.client.rename({
            conversationId: 'other',
            title: 'Independent',
            source: 'provider',
          })
        ).toMatchObject({ data: { title: 'Independent' } });
        const next = await peer.client.rename({
          conversationId,
          title: 'Claude-code (1)',
          source: 'manual',
        });
        expect(next).toMatchObject({ success: true, data: { title: 'Claude-code (1)' } });
        expect(
          await wire.client.rename({ conversationId, title: 'Another', source: 'provider' })
        ).toEqual(next);
      } finally {
        await peer.dispose();
      }
    }
  );

  it('allows repeated provider changes, same-text manual claims and untagged overwrites', async () => {
    const { conversationId } = baseCreate;
    await wire.client.create(baseCreate);
    const provider = (title: string) =>
      wire.client.rename({ conversationId, title, source: 'provider' });
    for (const title of ['First', 'Second']) {
      expect(await provider(title)).toMatchObject({ success: true, data: { title } });
    }
    await wire.client.rename({ conversationId, title: 'Second', source: 'manual' });
    await wire.client.patchConfig({ conversationId, patch: { model: 'other' } });
    await wire.client.reports.sessionActivity({ conversationId });
    expect(await provider('Third')).toMatchObject({
      data: { title: 'Second', config: { model: 'other' } },
    });
    expect(await wire.client.rename({ conversationId, title: 'Legacy' })).toMatchObject({
      data: { title: 'Legacy' },
    });
    expect(await provider('Fourth')).toMatchObject({ data: { title: 'Fourth' } });
  });

  it('preserves a matching claim and clears a stale claim on the next lifecycle write', async () => {
    const { conversationId } = baseCreate;
    const claim = () =>
      handle.connection.get<{ digest: string | null }>(
        'SELECT manual_title_digest AS digest FROM conversation_records WHERE id = ?',
        [conversationId]
      )?.digest;
    await wire.client.create(baseCreate);
    expect(claim()).toBeNull();
    await wire.client.rename({ conversationId, title: 'Manual', source: 'manual' });
    const saved = claim();
    expect(saved).toMatch(/^[a-f0-9]{64}$/);
    await wire.client.reports.sessionActivity({ conversationId });
    expect(claim()).toBe(saved);

    // Simulate the column a 13.4 writer changes, leaving the unknown digest alone.
    handle.connection.run('UPDATE conversation_records SET title = ? WHERE id = ?', [
      'manual',
      conversationId,
    ]);
    expect(claim()).toBe(saved);
    await wire.client.reports.sessionEnded({ conversationId });
    expect(claim()).toBeNull();
    expect(
      await wire.client.rename({ conversationId, title: 'Next', source: 'provider' })
    ).toMatchObject({ data: { title: 'Next' } });
    expect(claim()).toBeNull();
  });

  it('patchConfig mutates only the config payload', async () => {
    await wire.client.create(baseCreate);

    await clock.advanceTo(20_000);
    const updated = await wire.client.patchConfig({
      conversationId: 'conv-1',
      patch: { model: 'opus', initialQueue: [{ text: 'hello' }] },
    });
    expect(updated.success).toBe(true);
    if (!updated.success) throw new Error('expected success');
    expect(updated.data.record.config).toEqual({
      model: 'opus',
      initialQueue: [{ text: 'hello' }],
    });
    expect(updated.data.record.title).toBe('First conversation');
    expect(updated.data.record.updatedAt).toBe(20_000);
    expect(updated.data.skippedKeys).toEqual([]);
  });

  it('merges concurrent provider-option patches against authoritative config', async () => {
    await wire.client.create({
      ...baseCreate,
      config: {
        model: 'sonnet',
        collaborationMode: 'default',
        effort: 'high',
        modeId: 'restricted',
      },
    });
    const otherWire = createTestWire(conversationsContract, createConversationsController(runtime));
    try {
      const results = await Promise.all([
        wire.client.patchConfig({ conversationId: 'conv-1', patch: { collaborationMode: 'plan' } }),
        otherWire.client.patchConfig({ conversationId: 'conv-1', patch: { model: 'opus' } }),
      ]);
      expect(results.every((result) => result.success)).toBe(true);

      // Idempotent create returns the durable record, ignoring this stale client's old config.
      const persisted = await wire.client.create(baseCreate);
      expect(persisted).toMatchObject({
        success: true,
        data: {
          config: {
            model: 'opus',
            collaborationMode: 'plan',
            effort: 'high',
            modeId: 'restricted',
          },
        },
      });
    } finally {
      otherWire.dispose();
    }
  });

  it('merges option-map patches and conditionally clears stale choices', async () => {
    await wire.client.create({
      ...baseCreate,
      config: { initialQueue: [{ text: 'Review' }], options: { effort: 'high', fast: false } },
    });
    await Promise.all([
      wire.client.patchConfig({
        conversationId: 'conv-1',
        patch: {},
        mapPatch: { field: 'options', entries: { model: 'astra' } },
      }),
      wire.client.patchConfig({
        conversationId: 'conv-1',
        patch: {},
        mapPatch: { field: 'options', entries: { effort: 'xhigh' } },
      }),
    ]);
    const result = await wire.client.patchConfig({
      conversationId: 'conv-1',
      patch: {},
      mapPatch: {
        field: 'options',
        entries: { model: null, effort: null },
        expected: { model: 'astra', effort: 'high' },
      },
    });
    expect(result).toMatchObject({
      success: true,
      data: {
        record: {
          config: { initialQueue: [{ text: 'Review' }], options: { effort: 'xhigh', fast: false } },
        },
        skippedKeys: ['effort'],
      },
    });
    if (result.success) expect(result.data.record.config.options).not.toHaveProperty('model');
  });

  it.each(['B', 'C'])(
    'reports a skipped conditional write after another client selects %s',
    async (model) => {
      await wire.client.create({ ...baseCreate, config: { options: { model: 'A' } } });
      const otherWire = createTestWire(
        conversationsContract,
        createConversationsController(runtime)
      );
      try {
        await otherWire.client.patchConfig({
          conversationId: 'conv-1',
          patch: {},
          mapPatch: { field: 'options', entries: { model } },
        });
        const result = await wire.client.patchConfig({
          conversationId: 'conv-1',
          patch: {},
          mapPatch: { field: 'options', entries: { model: 'C' }, expected: { model: 'A' } },
        });
        expect(result).toMatchObject({
          success: true,
          data: { record: { config: { options: { model } } }, skippedKeys: ['model'] },
        });
        expect(await wire.client.create(baseCreate)).toMatchObject({
          success: true,
          data: { config: { options: { model } } },
        });
      } finally {
        await otherWire.dispose();
      }
    }
  );

  it.each(['A', false, undefined])(
    'applies a conditional option write when the previous value is %s',
    async (previous) => {
      await wire.client.create({
        ...baseCreate,
        config: { options: previous === undefined ? {} : { setting: previous } },
      });
      expect(
        await wire.client.patchConfig({
          conversationId: 'conv-1',
          patch: {},
          mapPatch: {
            field: 'options',
            entries: { setting: 'new' },
            expected: { setting: previous },
          },
        })
      ).toMatchObject({
        success: true,
        data: { record: { config: { options: { setting: 'new' } } }, skippedKeys: [] },
      });
    }
  );

  it('rename and config mutations of an unknown record are conversation-not-found errors', async () => {
    const renamed = await wire.client.rename({ conversationId: 'conv-missing', title: 'x' });
    expect(renamed).toMatchObject({
      success: false,
      error: { type: 'conversation-not-found', conversationId: 'conv-missing' },
    });

    const patched = await wire.client.patchConfig({
      conversationId: 'conv-missing',
      patch: { effort: 'high' },
    });
    expect(patched).toMatchObject({
      success: false,
      error: { type: 'conversation-not-found', conversationId: 'conv-missing' },
    });
  });

  it('delete removes the record and is idempotent', async () => {
    await wire.client.create(baseCreate);

    const deleted = await wire.client.delete({ conversationId: 'conv-1' });
    expect(deleted).toEqual({ success: true, data: undefined });

    // Deleting an absent record succeeds — Outbox retries replay the same delete.
    const replay = await wire.client.delete({ conversationId: 'conv-1' });
    expect(replay).toEqual({ success: true, data: undefined });

    const records = remote(conversationsContract.records, wire.client.records);
    const model = records(undefined);
    try {
      await model.states.list.refresh();
      expect(snapshot(model.states.list).value).toEqual({});
    } finally {
      await records.dispose();
    }
  });

  it('a live subscription sees mutations as diffs after the initial snapshot', async () => {
    await wire.client.create(baseCreate);

    const records = remote(conversationsContract.records, wire.client.records);
    const model = records(undefined);
    try {
      await model.states.list.refresh();
      expect(Object.keys(snapshot(model.states.list).value ?? {})).toEqual(['conv-1']);

      await wire.client.create({ ...baseCreate, conversationId: 'conv-2', title: 'Second' });
      await wire.client.rename({ conversationId: 'conv-1', title: 'Renamed live' });
      await vi.waitFor(() => {
        const value = snapshot(model.states.list).value;
        expect(value?.['conv-2']).toMatchObject({ title: 'Second' });
        expect(value?.['conv-1']).toMatchObject({ title: 'Renamed live' });
      });

      await wire.client.delete({ conversationId: 'conv-2' });
      await vi.waitFor(() => {
        expect(snapshot(model.states.list).value?.['conv-2']).toBeUndefined();
      });
    } finally {
      await records.dispose();
    }
  });
});

describe('conversations lifecycle reports', () => {
  // Session runtimes are the second feeder (spec §3.3): they report lifecycle facts into the
  // index component; the last-observed providerSessionId update lives in exactly one place.
  let handle: TempStoreHandle<ConversationsDb>;
  let clock: ManualClock;
  let runtime: ConversationsRuntime;
  let wire: TestWire<typeof conversationsContract>;

  beforeEach(async () => {
    handle = await conversationsStore.openTemp();
    clock = new ManualClock(10_000);
    runtime = new ConversationsRuntime({
      handle,
      clock,
      attachments: new LocalAttachmentStore(path.join(path.dirname(handle.path), 'attachments')),
    });
    wire = createTestWire(conversationsContract, createConversationsController(runtime));
    await wire.client.create(baseCreate);
  });

  afterEach(() => {
    wire.dispose();
    runtime.dispose();
    handle.close();
  });

  async function recordSnapshot() {
    const records = remote(conversationsContract.records, wire.client.records);
    const model = records(undefined);
    try {
      await model.states.list.refresh();
      return snapshot(model.states.list).value?.['conv-1'];
    } finally {
      await records.dispose();
    }
  }

  it('session start stamps lastSpawnedAt and the observed provider session id', async () => {
    await clock.advanceTo(20_000);
    const reported = await wire.client.reports.sessionStarted({
      conversationId: 'conv-1',
      providerSessionId: 'provider-session-9',
      resumeOutcome: null,
    });
    expect(reported).toEqual({ success: true, data: undefined });

    expect(await recordSnapshot()).toMatchObject({
      lastSpawnedAt: 20_000,
      providerSessionId: 'provider-session-9',
      providerSessionIdObservedAt: 20_000,
      // A fresh start is not a resume attempt; the outcome stays never-resumed.
      lastResumeOutcome: 'never-resumed',
      updatedAt: 20_000,
    });
  });

  it('resume outcomes record loaded and replaced-by-new', async () => {
    await clock.advanceTo(20_000);
    await wire.client.reports.sessionStarted({
      conversationId: 'conv-1',
      providerSessionId: 'provider-session-9',
      resumeOutcome: 'loaded',
    });
    expect(await recordSnapshot()).toMatchObject({ lastResumeOutcome: 'loaded' });

    await clock.advanceTo(30_000);
    // The loadSession-fallback moment: the provider pruned its transcript, resume fell back
    // to a new session — the honest "history could not be restored" signal (spec §7.4).
    await wire.client.reports.sessionStarted({
      conversationId: 'conv-1',
      providerSessionId: 'provider-session-10',
      resumeOutcome: 'replaced-by-new',
    });
    expect(await recordSnapshot()).toMatchObject({
      lastResumeOutcome: 'replaced-by-new',
      providerSessionId: 'provider-session-10',
      providerSessionIdObservedAt: 30_000,
      lastSpawnedAt: 30_000,
    });
  });

  it('mid-stream provider-id rebinds update the linkage sub-record', async () => {
    await wire.client.reports.sessionStarted({
      conversationId: 'conv-1',
      providerSessionId: 'provider-session-9',
      resumeOutcome: null,
    });

    await clock.advanceTo(25_000);
    await wire.client.reports.providerSessionId({
      conversationId: 'conv-1',
      providerSessionId: 'provider-session-rebound',
    });
    expect(await recordSnapshot()).toMatchObject({
      providerSessionId: 'provider-session-rebound',
      providerSessionIdObservedAt: 25_000,
      // The rebind touches only the linkage; spawn stamp is untouched.
      lastSpawnedAt: 10_000,
    });
  });

  it('activity and session end stamp lastSessionActivityAt', async () => {
    await clock.advanceTo(21_000);
    await wire.client.reports.sessionActivity({ conversationId: 'conv-1' });
    expect(await recordSnapshot()).toMatchObject({ lastSessionActivityAt: 21_000 });

    await clock.advanceTo(22_000);
    await wire.client.reports.sessionEnded({ conversationId: 'conv-1' });
    expect(await recordSnapshot()).toMatchObject({ lastSessionActivityAt: 22_000 });
  });

  it('reports for unknown records are conversation-not-found errors', async () => {
    // A report must never create a record (conv.records-only: reports carry facts about
    // records that exist; deletion wins over late reports).
    const reported = await wire.client.reports.sessionStarted({
      conversationId: 'conv-unknown',
      providerSessionId: 's',
      resumeOutcome: null,
    });
    expect(reported).toMatchObject({
      success: false,
      error: { type: 'conversation-not-found', conversationId: 'conv-unknown' },
    });
  });
});

describe('conversations durability', () => {
  it('preserves pre-migration titles without inferring ownership', () => {
    const handle = conversationsStore.openAtMigration(1);
    try {
      handle.connection.exec(`INSERT INTO conversation_records
        (id,provider,type,cwd,workspace_path,created_at,title,config,provider_link,last_resume_outcome,updated_at)
        VALUES ('conv-1','claude-code','acp','/work/repo','/work/repo',1000,'Legacy',
          '{"version":"1","value":{"model":"sonnet"}}',
          '{"version":"1","providerSessionId":null,"idRegime":"provider-minted","observedAt":null}',
          'never-resumed',1000)`);
      handle.migrateToLatest();
      const runtime = new ConversationsRuntime({
        handle,
        attachments: new LocalAttachmentStore(path.join(path.dirname(handle.path), 'attachments')),
      });
      try {
        expect(runtime.create(baseCreate)).toMatchObject({
          data: { title: 'Legacy', config: baseCreate.config },
        });
        expect(
          runtime.rename({ conversationId: 'conv-1', title: 'Provider', source: 'provider' })
        ).toMatchObject({ data: { title: 'Provider' } });
      } finally {
        runtime.dispose();
      }
    } finally {
      handle.close();
    }
  });

  it('records survive a runtime restart on the same database file', async () => {
    // Worker restart / host reboot: a fresh runtime over the same WAL SQLite file serves
    // every durable record, not just live sessions (spec §4.1).
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'emdash-conversations-'));
    const dbFile = path.join(dir, 'conversations.db');
    try {
      const clock = new ManualClock(10_000);

      const firstHandle = conversationsStore.open(dbFile);
      const firstRuntime = new ConversationsRuntime({
        handle: firstHandle,
        clock,
        attachments: new LocalAttachmentStore(path.join(dir, 'attachments')),
      });
      const created = firstRuntime.create(baseCreate);
      expect(created.success).toBe(true);
      firstRuntime.rename({
        conversationId: baseCreate.conversationId,
        title: 'Violet',
        source: 'manual',
      });
      firstRuntime.dispose();
      firstHandle.close();

      const secondHandle = conversationsStore.open(dbFile);
      const secondRuntime = new ConversationsRuntime({
        handle: secondHandle,
        clock,
        attachments: new LocalAttachmentStore(path.join(dir, 'attachments')),
      });
      const wire = createTestWire(
        conversationsContract,
        createConversationsController(secondRuntime)
      );
      const records = remote(conversationsContract.records, wire.client.records);
      const model = records(undefined);
      try {
        await wire.client.rename({
          conversationId: baseCreate.conversationId,
          title: 'Elm',
          source: 'provider',
        });
        await model.states.list.refresh();
        expect(snapshot(model.states.list).value).toMatchObject({
          'conv-1': {
            conversationId: 'conv-1',
            title: 'Violet',
            config: { model: 'sonnet' },
            idRegime: 'provider-minted',
            lastResumeOutcome: 'never-resumed',
          },
        });
      } finally {
        await records.dispose();
        wire.dispose();
        secondRuntime.dispose();
        secondHandle.close();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

import { openFixture, type FixtureDb } from '@tooling/utils/db';
import { inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import { appSettings } from '@core/services/app-db/node/schema';
import { PromptLibraryService, type PromptLibraryKV } from './prompt-library-service';

const custom = { id: 'custom', title: 'Custom', prompt: 'Do the custom thing' };
const legacyKeys = ['promptLibrary', 'promptLibrarySeedVersion', 'reviewPrompt'];

describe('PromptLibraryService', () => {
  let fixture: FixtureDb;
  let store: AppDbKeyValueStore<PromptLibraryKV>;
  let service: PromptLibraryService;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    store = new AppDbKeyValueStore<PromptLibraryKV>(fixture.db, 'prompt-library');
    service = new PromptLibraryService(fixture.db, store);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fixture.close();
  });

  const storedPrompts = () =>
    fixture.sqlite
      .prepare(`SELECT value FROM kv WHERE key = 'prompt-library:prompts'`)
      .pluck()
      .get();
  /** Fails the database itself, so every way of reading or writing the store is covered. */
  const breakReads = () => fixture.sqlite.exec('ALTER TABLE kv RENAME TO kv_unreadable');
  const repairReads = () => fixture.sqlite.exec('ALTER TABLE kv_unreadable RENAME TO kv');
  const breakPromptWrites = () =>
    fixture.sqlite.exec(
      `CREATE TRIGGER fail_insert BEFORE INSERT ON kv WHEN NEW.key = 'prompt-library:prompts'
       BEGIN SELECT RAISE(ABORT, 'disk full'); END`
    );
  const repairPromptWrites = () => fixture.sqlite.exec('DROP TRIGGER fail_insert');

  it('updatePrompts rejects when the write fails', async () => {
    await service.updatePrompts([custom]);
    breakPromptWrites();

    await expect(service.updatePrompts([])).rejects.toThrow();
    await expect(service.upsertReviewPrompt('Review it')).rejects.toThrow();

    repairPromptWrites();
    expect(await service.getPrompts()).toContainEqual(custom);
  });

  it('a failed read does not overwrite saved prompts', async () => {
    await service.initialize();
    await service.updatePrompts([custom]);
    const stored = storedPrompts();
    const read = store.getOrThrow.bind(store);
    vi.spyOn(store, 'getOrThrow').mockImplementation(async (key) => {
      if (key === 'prompts') throw new Error('database is locked');
      return read(key);
    });

    const results = await Promise.allSettled([
      service.getPrompts(),
      service.upsertReviewPrompt('Review it'),
    ]);

    expect(storedPrompts()).toBe(stored);
    expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  });

  it('rejects saved prompts it cannot parse and leaves them alone', async () => {
    await service.initialize();
    fixture.sqlite
      .prepare(`UPDATE kv SET value = '[{"id":"future"}]' WHERE key = 'prompt-library:prompts'`)
      .run();

    await expect(service.getPrompts()).rejects.toThrow('not readable');
    await expect(service.upsertReviewPrompt('Review it')).rejects.toThrow('not readable');
    expect(storedPrompts()).toBe('[{"id":"future"}]');
  });

  it('failed prompt write keeps legacy prompts', async () => {
    await fixture.db.insert(appSettings).values([
      { key: 'promptLibrary', value: JSON.stringify([custom]) },
      { key: 'reviewPrompt', value: JSON.stringify('My review') },
    ]);
    const legacyRows = () =>
      fixture.db.select().from(appSettings).where(inArray(appSettings.key, legacyKeys)).all();
    breakPromptWrites();

    await service.initialize();
    expect(legacyRows()).toHaveLength(2);

    repairPromptWrites();
    await service.initialize();
    expect(legacyRows()).toHaveLength(0);
    const prompts = await service.getPrompts();
    expect(prompts).toContainEqual(custom);
    expect(prompts.find(({ id }) => id === 'review-prompt')?.prompt).toBe('My review');
  });

  it('starts up with an unreadable store and leaves the saved prompts alone', async () => {
    await service.updatePrompts([custom]);
    const stored = storedPrompts();
    breakReads();

    await expect(service.initialize()).resolves.toBeUndefined();

    repairReads();
    expect(storedPrompts()).toBe(stored);
    expect(await service.getPrompts()).toContainEqual(custom);
  });
});

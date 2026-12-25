import { inspect } from 'node:util';
import { openFixture, type FixtureDb } from '@tooling/utils/db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppDbKeyValueStore } from './key-value-store';

let fixture: FixtureDb;
beforeEach(async () => {
  fixture = await openFixture('empty');
});
afterEach(() => fixture.close());

it('failed set does not log the value', async () => {
  fixture.sqlite.exec(
    `CREATE TRIGGER fail_kv BEFORE INSERT ON kv BEGIN SELECT RAISE(ABORT, 'disk full'); END`
  );
  const logger = { error: vi.fn() };
  const store = new AppDbKeyValueStore<{ prompts: string }>(fixture.db, 'prompt-library', logger);

  await store.set('prompts', 'my private prompt');

  expect(logger.error).toHaveBeenCalledOnce();
  const [, context] = logger.error.mock.calls[0]!;
  expect(context).not.toHaveProperty('value');
  expect(inspect(context, { depth: null, showHidden: true })).not.toContain('my private prompt');
  expect(inspect(context)).toContain('disk full');
});

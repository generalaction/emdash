import type Database from 'better-sqlite3';
import { afterEach, beforeEach, vi } from 'vitest';
import type { AppDb } from '@core/services/app-db/node/db';
import { resetAppDbForTests, setAppDb } from '@main/db/instance';

export function installAppDbTestInstance(createDatabase: () => AppDb): void {
  beforeEach(() => {
    resetAppDbForTests();
    setAppDb({
      db: createDatabase(),
      sqlite: {} as Database.Database,
      close: vi.fn(),
    });
  });
  afterEach(() => resetAppDbForTests());
}

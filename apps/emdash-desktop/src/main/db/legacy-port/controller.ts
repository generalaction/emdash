import { drizzle } from 'drizzle-orm/better-sqlite3';
import { app } from 'electron';
import type { LegacyImportSource } from '@core/primitives/legacy-port/api/legacy-port';
import * as schema from '@core/services/app-db/node/schema';
import { getAppDb } from '@main/db/instance';
import { log } from '@main/lib/logger';
import { withMigratedBetaDatabase } from './beta-import';
import { openLegacyReadOnly } from './legacy-source/open-readonly';
import {
  hasBetaDatabaseFile,
  hasLegacyDatabaseFile,
  resolveExistingBetaDatabasePath,
  resolveExistingLegacyDatabasePath,
} from './legacy-source/path';
import {
  createDefaultLegacyPortStateStore,
  runLegacyPort,
  type RunLegacyPortOptions,
} from './service';
import { createLegacyPortPreview } from './source-analysis';

export const legacyPortOperations = {
  checkStatus: async () => {
    const userDataPath = app.getPath('userData');
    const hasLegacyDb = hasLegacyDatabaseFile(userDataPath);
    const hasBetaDb = hasBetaDatabaseFile(userDataPath);
    const stateStore = await createDefaultLegacyPortStateStore();
    const portStatus = await stateStore.getStatus();
    return {
      hasImportSources: hasLegacyDb || hasBetaDb,
      portStatus: portStatus ?? null,
    };
  },

  getPreview: async () => {
    const userDataPath = app.getPath('userData');
    const hasLegacyDb = hasLegacyDatabaseFile(userDataPath);
    const hasBetaDb = hasBetaDatabaseFile(userDataPath);
    const legacyPath = resolveExistingLegacyDatabasePath(userDataPath);
    const betaPath = resolveExistingBetaDatabasePath(userDataPath);
    let legacyDb: ReturnType<typeof openLegacyReadOnly> | null = null;
    try {
      legacyDb = hasLegacyDb ? openLegacyReadOnly(legacyPath) : null;
      if (!hasBetaDb) {
        return createLegacyPortPreview({
          appDb: getAppDb(),
          betaDb: null,
          legacyDb,
          hasLegacyDb,
          hasBetaDb,
        });
      }
      // The beta file keeps the schema it was last opened with, which the current schema
      // cannot read, so the preview reads a migrated copy just as the import does.
      return await withMigratedBetaDatabase(betaPath, userDataPath, (migratedBetaPath) => {
        const betaSqlite = openLegacyReadOnly(migratedBetaPath);
        try {
          return createLegacyPortPreview({
            appDb: getAppDb(),
            betaDb: drizzle(betaSqlite, { schema }),
            legacyDb,
            hasLegacyDb,
            hasBetaDb,
          });
        } finally {
          betaSqlite.close();
        }
      });
    } catch (error) {
      log.warn('legacy-port controller: failed to read preview counts', {
        error: error instanceof Error ? error.message : String(error),
      });
      return createLegacyPortPreview({
        appDb: getAppDb(),
        betaDb: null,
        legacyDb: null,
        hasLegacyDb,
        hasBetaDb,
      });
    } finally {
      legacyDb?.close();
    }
  },

  runImport: async (
    args?: {
      sources?: LegacyImportSource[];
      conflictChoices?: Record<string, LegacyImportSource>;
    },
    hooks: Pick<RunLegacyPortOptions, 'onDataReplaced'> = {}
  ) => {
    const userDataPath = app.getPath('userData');
    try {
      await runLegacyPort(userDataPath, {
        sources: args?.sources,
        conflictChoices: args?.conflictChoices,
        onDataReplaced: hooks.onDataReplaced,
      });
      return { success: true };
    } catch (error) {
      log.error('legacy-port controller: import failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Import failed',
      };
    }
  },
};

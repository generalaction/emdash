import { resolve } from 'node:path';
import { app } from 'electron';
import { assertUserDataConfigured, getAppConfig } from '@main/bootstrap/core/config';
import { resolveDefaultDatabasePath } from './database-file';

export interface ResolveDatabasePathOptions {
  userDataPath?: string;
}

export function resolveDatabasePath(options: ResolveDatabasePathOptions = {}): string {
  const explicitDbFile = getAppConfig().dbFile;
  if (explicitDbFile) {
    return resolve(explicitDbFile);
  }

  if (options.userDataPath) return resolveDefaultDatabasePath(options.userDataPath);
  assertUserDataConfigured();
  return resolveDefaultDatabasePath(app.getPath('userData'));
}

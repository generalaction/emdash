const OPERATIONAL_SQLITE_CODES = new Set([
  'SQLITE_PERM',
  'SQLITE_ABORT',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_NOMEM',
  'SQLITE_READONLY',
  'SQLITE_INTERRUPT',
  'SQLITE_IOERR',
  'SQLITE_FULL',
  'SQLITE_CANTOPEN',
  'SQLITE_PROTOCOL',
  'SQLITE_CORRUPT',
  'SQLITE_TOOBIG',
  'SQLITE_NOLFS',
  'SQLITE_AUTH',
  'SQLITE_NOTADB',
]);

export function isOperationalSqliteError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown };
  if (typeof candidate.code !== 'string') return false;
  for (const baseCode of OPERATIONAL_SQLITE_CODES) {
    if (candidate.code === baseCode || candidate.code.startsWith(`${baseCode}_`)) return true;
  }
  return false;
}

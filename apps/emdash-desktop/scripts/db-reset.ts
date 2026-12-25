/**
 * Deletes the development databases so the app starts fresh.
 *
 * Honors EMDASH_DB_FILE: when set, the override family (main DB plus the
 * derived file-search / automations / operations siblings and their SQLite
 * sidecars) is deleted instead of the default dev databases. Runs on plain
 * Node so it works on every platform — no shell `rm -f` with hardcoded paths.
 */
import { realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type DbResetOptions = {
  dbFile: string | undefined;
  platform: NodeJS.Platform;
  home: string;
  appData?: string | undefined;
  userDataDir?: string | undefined;
  xdgConfigHome?: string | undefined;
};

const SIBLING_SUFFIXES = ['-file-search', '-automations', '-operations', '-editor-buffers'];
const SIDECAR_SUFFIXES = ['', '-wal', '-shm'];

/** Mirrors the app's sibling-path derivation (see file-search/database-path.ts). */
function siblingPath(appDbPath: string, suffix: string): string {
  const extension = path.extname(appDbPath);
  const basename = path.basename(appDbPath, extension);
  return path.join(path.dirname(appDbPath), `${basename}${suffix}${extension || '.db'}`);
}

function withSidecars(files: string[]): string[] {
  return files.flatMap((file) => SIDECAR_SUFFIXES.map((suffix) => `${file}${suffix}`));
}

function configuredUserDataDir(options: DbResetOptions): string {
  const dirName = 'emdash-dev';
  switch (options.platform) {
    case 'darwin':
      return path.join(options.home, 'Library', 'Application Support', dirName);
    case 'win32':
      return path.join(options.appData ?? path.join(options.home, 'AppData', 'Roaming'), dirName);
    default:
      return path.join(options.xdgConfigHome ?? path.join(options.home, '.config'), dirName);
  }
}

function defaultUserDataDir(options: DbResetOptions): string {
  return options.userDataDir ?? configuredUserDataDir(options);
}

function pathApi(platform: NodeJS.Platform): typeof path {
  return platform === 'win32' ? path.win32 : path.posix;
}

function canonicalPath(filePath: string, platform: NodeJS.Platform): string | undefined {
  const api = pathApi(platform);
  const absolute = api.resolve(filePath);
  if (platform !== process.platform) return absolute;

  const missing: string[] = [];
  let current = absolute;
  while (true) {
    try {
      const resolved = realpathSync.native(current);
      return api.join(resolved, ...missing.reverse());
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
        return undefined;
      }
      const parent = api.dirname(current);
      if (parent === current) return undefined;
      missing.push(api.basename(current));
      current = parent;
    }
  }
}

function comparePath(filePath: string, platform: NodeJS.Platform): string | undefined {
  const canonical = canonicalPath(filePath, platform);
  if (!canonical) return undefined;
  const normalized = pathApi(platform).normalize(canonical);
  return platform === 'darwin' || platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function productionProfileDirs(options: DbResetOptions): string[] {
  const api = pathApi(options.platform);
  const appData = options.appData ?? api.join(options.home, 'AppData', 'Roaming');
  const roots =
    options.platform === 'darwin'
      ? [api.join(options.home, 'Library', 'Application Support')]
      : options.platform === 'win32'
        ? [appData, api.join(options.home, 'AppData', 'Roaming')]
        : [
            options.xdgConfigHome ?? api.join(options.home, '.config'),
            api.join(options.home, '.config'),
          ];
  const names =
    options.platform === 'linux' ? ['emdash', 'emdash-canary'] : ['Emdash', 'Emdash-canary'];
  return [...new Set(roots.flatMap((root) => names.map((name) => api.join(root, name))))];
}

export function isProductionUserDataDir(options: DbResetOptions, dir: string): boolean {
  const target = comparePath(dir, options.platform);
  if (!target) throw new Error(`Unable to verify the database directory safely: ${dir}`);
  const production = productionProfileDirs(options).map((candidate) =>
    comparePath(candidate, options.platform)
  );
  if (production.some((candidate) => candidate === undefined)) {
    throw new Error('Unable to verify the production database locations safely.');
  }
  return production.some((candidate) => candidate === target);
}

export function resolveDbResetTargets(options: DbResetOptions): string[] {
  if (options.dbFile) {
    const family = [
      options.dbFile,
      ...SIBLING_SUFFIXES.map((suffix) => siblingPath(options.dbFile as string, suffix)),
    ];
    return withSidecars(family);
  }

  const dir = defaultUserDataDir(options);
  const family = [
    path.join(dir, 'emdash3.db'),
    path.join(dir, 'emdash4.db'),
    ...SIBLING_SUFFIXES.map((suffix) => path.join(dir, `emdash4${suffix}.db`)),
    ...['conversations.db', 'mementos.db', 'pull-requests.db', 'workspace-registry.db'].map(
      (name) => path.join(dir, name)
    ),
  ];
  return withSidecars(family);
}

export function runDbReset(
  options: DbResetOptions & { force?: boolean; isProduction?: boolean }
): string[] {
  const dir = options.dbFile ? path.dirname(options.dbFile) : defaultUserDataDir(options);
  const defaultDir = configuredUserDataDir(options);
  const production =
    options.isProduction === true ||
    isProductionUserDataDir(options, dir) ||
    isProductionUserDataDir(options, defaultDir);
  if (!options.force && production) {
    throw new Error(
      `Refusing to reset the production profile at ${dir}. Pass --force to continue.`
    );
  }
  const targets = resolveDbResetTargets(options);
  for (const target of targets) {
    rmSync(target, { force: true });
  }
  return targets;
}

function main(): void {
  const options: DbResetOptions = {
    dbFile: process.env.EMDASH_DB_FILE?.trim() || undefined,
    platform: process.platform,
    home: os.homedir(),
    appData: process.env.APPDATA,
    userDataDir: process.env.EMDASH_USER_DATA_DIR?.trim() || undefined,
    xdgConfigHome: process.env.XDG_CONFIG_HOME?.trim() || undefined,
  };
  const targets = runDbReset({ ...options, force: process.argv.includes('--force') });

  const scope = process.env.EMDASH_DB_FILE
    ? `EMDASH_DB_FILE family at ${process.env.EMDASH_DB_FILE}`
    : `userData directory ${path.dirname(targets[0] ?? defaultUserDataDir(options))}`;
  console.log(`db:reset: removed the ${scope} (${targets.length} paths checked).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

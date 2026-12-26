/**
 * Deletes the development databases so the app starts fresh.
 *
 * Honors EMDASH_DB_FILE: when set, the override family (main DB plus the
 * derived file-search / automations / operations siblings and their SQLite
 * sidecars) is deleted instead of the default dev databases. Runs on plain
 * Node so it works on every platform — no shell `rm -f` with hardcoded paths.
 */
import { realpathSync, rmSync, statSync } from 'node:fs';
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
  /** The OS account home, independent of HOME and other environment overrides. */
  userInfoHome?: string | undefined;
};

const SIBLING_SUFFIXES = ['-file-search', '-automations', '-operations', '-editor-buffers'];
const SIDECAR_SUFFIXES = ['', '-wal', '-shm'];
const PROFILE_DATABASE_NAMES = [
  'emdash3.db',
  'emdash4.db',
  ...SIBLING_SUFFIXES.map((suffix) => `emdash4${suffix}.db`),
  'conversations.db',
  'mementos.db',
  'pull-requests.db',
  'workspace-registry.db',
];

/**
 * Path helpers for the platform being reset, which is not always the host:
 * the tests resolve Windows targets on POSIX hosts and the reverse.
 */
function pathApi(platform: NodeJS.Platform): typeof path {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Mirrors the app's sibling-path derivation (see file-search/database-path.ts). */
function siblingPath(appDbPath: string, suffix: string, platform: NodeJS.Platform): string {
  const api = pathApi(platform);
  const extension = api.extname(appDbPath);
  const basename = api.basename(appDbPath, extension);
  return api.join(api.dirname(appDbPath), `${basename}${suffix}${extension || '.db'}`);
}

function withSidecars(files: string[]): string[] {
  return files.flatMap((file) => SIDECAR_SUFFIXES.map((suffix) => `${file}${suffix}`));
}

function configuredUserDataDir(options: DbResetOptions): string {
  const api = pathApi(options.platform);
  const dirName = 'emdash-dev';
  switch (options.platform) {
    case 'darwin':
      return api.join(options.home, 'Library', 'Application Support', dirName);
    case 'win32':
      return api.join(options.appData ?? api.join(options.home, 'AppData', 'Roaming'), dirName);
    default:
      return api.join(options.xdgConfigHome ?? api.join(options.home, '.config'), dirName);
  }
}

function defaultUserDataDir(options: DbResetOptions): string {
  return options.userDataDir ?? configuredUserDataDir(options);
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
  const homes = [...new Set([options.home, options.userInfoHome].filter(Boolean) as string[])];
  const roots = homes.flatMap((home) => {
    if (options.platform === 'darwin') {
      return [api.join(home, 'Library', 'Application Support')];
    }
    if (options.platform === 'win32') {
      return [
        api.join(home, 'AppData', 'Roaming'),
        ...(home === options.home && options.appData ? [options.appData] : []),
      ];
    }
    return [
      api.join(home, '.config'),
      ...(home === options.home && options.xdgConfigHome ? [options.xdgConfigHome] : []),
    ];
  });
  return [
    ...new Set(
      roots.flatMap((root) => ['emdash', 'emdash-canary'].map((name) => api.join(root, name)))
    ),
  ];
}

export function isProductionUserDataDir(options: DbResetOptions, dir: string): boolean {
  if (hasProductionDirectoryName(dir, options.platform)) return true;
  const target = inspectPath(dir, options.platform, 'directory');
  if (hasProductionDirectoryName(target.canonical, options.platform)) return true;
  const production = productionProfileDirs(options).map((candidate) =>
    inspectPath(candidate, options.platform, 'directory', true)
  );
  return production.some(
    (candidate) =>
      candidate !== undefined &&
      (candidate.canonical === target.canonical || sameIdentity(candidate, target))
  );
}

export function resolveDbResetTargets(options: DbResetOptions): string[] {
  const api = pathApi(options.platform);
  if (options.dbFile) {
    const family = [
      options.dbFile,
      ...SIBLING_SUFFIXES.map((suffix) =>
        siblingPath(options.dbFile as string, suffix, options.platform)
      ),
    ];
    return withSidecars(family);
  }

  const dir = defaultUserDataDir(options);
  const family = PROFILE_DATABASE_NAMES.map((name) => api.join(dir, name));
  return withSidecars(family);
}

export function runDbReset(
  options: DbResetOptions & { force?: boolean; isProduction?: boolean }
): string[] {
  const dir = options.dbFile
    ? pathApi(options.platform).dirname(options.dbFile)
    : defaultUserDataDir(options);
  const targets = resolveDbResetTargets(options);
  if (!options.force) {
    const defaultDirs = [
      configuredUserDataDir(options),
      ...(options.userInfoHome
        ? [configuredUserDataDir({ ...options, home: options.userInfoHome })]
        : []),
    ];
    const production =
      options.isProduction === true ||
      isProductionTarget(options, dir, options.dbFile, targets) ||
      defaultDirs.some((defaultDir) => isProductionTarget(options, defaultDir, undefined, targets));
    if (production) {
      throw new Error(
        `Refusing to reset the production profile at ${dir}. Pass --force to continue.`
      );
    }
  }
  for (const target of targets) {
    rmSync(target, { force: true });
  }
  return targets;
}

/**
 * Kept as bigint: NTFS file IDs use all 64 bits, so the default Number fields
 * round them and can report two different files as the same one.
 */
type PathIdentity = { dev: bigint; ino: bigint };
type InspectedPath = { canonical: string; identity?: PathIdentity; exists?: boolean };

function sameIdentity(left: InspectedPath, right: InspectedPath): boolean {
  return (
    left.identity !== undefined &&
    right.identity !== undefined &&
    left.identity.dev === right.identity.dev &&
    left.identity.ino === right.identity.ino
  );
}

function inspectPath(
  filePath: string,
  platform: NodeJS.Platform,
  kind: 'directory' | 'file',
  allowMissing = false
): InspectedPath {
  const canonical = comparePath(filePath, platform);
  if (!canonical) throw new Error(`Unable to verify the database path safely: ${filePath}`);
  if (platform !== process.platform) return { canonical };
  try {
    const info = statSync(filePath, { bigint: true });
    if (kind === 'directory' && !info.isDirectory()) {
      throw new Error(`Unable to verify the database directory safely: ${filePath}`);
    }
    if (kind === 'file' && !info.isFile()) {
      throw new Error(`Unable to verify the database file safely: ${filePath}`);
    }
    return { canonical, identity: { dev: info.dev, ino: info.ino }, exists: true };
  } catch (error) {
    if (isMissingPathError(error) && allowMissing) return { canonical, exists: false };
    if (isMissingPathError(error)) return { canonical, exists: false };
    if (error instanceof Error && error.message.startsWith('Unable to verify')) throw error;
    throw new Error(`Unable to verify the database path safely: ${filePath}`);
  }
}

function isProductionTarget(
  options: DbResetOptions,
  dir: string,
  dbFile: string | undefined = undefined,
  targets: string[] = resolveDbResetTargets(options)
): boolean {
  if (hasProductionDirectoryName(dir, options.platform)) return true;
  const directory = inspectPath(dir, options.platform, 'directory');
  if (hasProductionDirectoryName(directory.canonical, options.platform)) return true;
  const candidates = productionProfileDirs(options);
  for (const candidate of candidates) {
    const production = inspectPath(candidate, options.platform, 'directory', true);
    if (production.canonical === directory.canonical || sameIdentity(production, directory)) {
      return true;
    }
  }
  const targetFiles = dbFile ? [dbFile, ...targets] : targets;
  const productionFiles = productionProfileDirs(options).flatMap((candidate) =>
    withSidecars(
      PROFILE_DATABASE_NAMES.map((name) => pathApi(options.platform).join(candidate, name))
    )
  );
  for (const target of targetFiles) {
    const inspectedTarget = inspectPath(target, options.platform, 'file', true);
    if (inspectedTarget.exists === false) continue;
    for (const productionFile of productionFiles) {
      const inspectedProduction = inspectPath(productionFile, options.platform, 'file', true);
      if (
        inspectedTarget.canonical === inspectedProduction.canonical ||
        sameIdentity(inspectedProduction, inspectedTarget)
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasProductionDirectoryName(filePath: string, platform: NodeJS.Platform): boolean {
  const normalized = pathApi(platform).normalize(filePath);
  const directoryName = pathApi(platform).basename(normalized);
  return /^(?:emdash|emdash-canary)$/i.test(directoryName);
}

function isMissingPathError(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

export function main(): void {
  try {
    const options: DbResetOptions = {
      dbFile: process.env.EMDASH_DB_FILE?.trim() || undefined,
      platform: process.platform,
      home: os.homedir(),
      userInfoHome: os.userInfo().homedir,
      appData: process.env.APPDATA?.trim() || undefined,
      userDataDir: process.env.EMDASH_USER_DATA_DIR?.trim() || undefined,
      xdgConfigHome: process.env.XDG_CONFIG_HOME?.trim() || undefined,
    };
    const targets = runDbReset({ ...options, force: process.argv.includes('--force') });
    const scope = options.dbFile
      ? `EMDASH_DB_FILE family at ${options.dbFile}`
      : `userData directory ${path.dirname(targets[0] ?? defaultUserDataDir(options))}`;
    console.log(`db:reset: removed the ${scope} (${targets.length} paths checked).`);
  } catch (error) {
    console.error(`db:reset: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

/**
 * Node resolves the entry module through symlinks and junctions, and Windows
 * keeps whichever drive-letter casing the command used, so the two spellings
 * are compared as canonical paths rather than as strings.
 */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  const resolved = path.resolve(entry);
  if (resolved === self) return true;
  const canonicalEntry = comparePath(resolved, process.platform);
  return canonicalEntry !== undefined && canonicalEntry === comparePath(self, process.platform);
}

if (isEntryPoint()) {
  main();
}

import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { parse } from 'yaml';

type Dependencies = Record<string, string | { version: string }>;
interface LockNode {
  dependencies?: Dependencies;
  optionalDependencies?: Dependencies;
}
interface WorkspaceLock {
  lockfileVersion: string;
  importers: Record<string, LockNode>;
  snapshots: Record<string, LockNode>;
}

function packageId(directory: string): string {
  const { name, version } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  if (typeof name !== 'string' || typeof version !== 'string')
    throw new Error(`Missing package identity: ${directory}`);
  return `${name}@${version}`;
}

function desktopProductionClosure(workspaceRoot: string): Set<string> {
  const lock: WorkspaceLock = parse(readFileSync(join(workspaceRoot, 'pnpm-lock.yaml'), 'utf8'));
  if (lock.lockfileVersion !== '9.0')
    throw new Error(`Unsupported pnpm lockfile version: ${lock.lockfileVersion}`);
  const allowed = new Set<string>();
  const visited = new Set<string>();

  function visit(key: string, node: LockNode | undefined) {
    if (!node) throw new Error(`Missing production dependency in pnpm-lock.yaml: ${key}`);
    if (visited.has(key)) return;
    visited.add(key);
    for (const [name, value] of Object.entries({
      ...node.dependencies,
      ...node.optionalDependencies,
    })) {
      const ref = typeof value === 'string' ? value : value.version;
      if (ref.startsWith('link:')) {
        // Workspace importer keys always use POSIX paths, including on Windows.
        const importer = posix.join(key, ref.slice('link:'.length));
        allowed.add(packageId(join(workspaceRoot, importer)));
        visit(importer, lock.importers[importer]);
      } else {
        // An npm alias already references the full target snapshot key.
        const snapshot = Object.hasOwn(lock.snapshots, `${name}@${ref}`) ? `${name}@${ref}` : ref;
        // Follow each peer/patch context, but compare physical package.json identities.
        allowed.add(snapshot.split('(', 1)[0]);
        visit(snapshot, lock.snapshots[snapshot]);
      }
    }
  }
  const desktop = 'apps/emdash-desktop';
  visit(desktop, lock.importers[desktop]);
  return allowed;
}

/** Verify the hoisted deploy tree against the source lock, not the lock produced by deploy. */
export function verifyDeploymentDependencies(workspaceRoot: string, deployDir: string): void {
  const allowed = desktopProductionClosure(workspaceRoot);
  const root = realpathSync(deployDir);
  const visited = new Set<string>();
  const unexpected: string[] = [];

  function inside(directory: string): string {
    const physical = realpathSync(directory);
    const local = relative(root, physical);
    if (isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`)) {
      throw new Error(
        `Package directory resolves outside deployment: ${relative(root, directory)}`
      );
    }
    return physical;
  }
  function scan(directory: string) {
    const physical = inside(directory);
    if (visited.has(physical)) return;
    visited.add(physical);
    for (const name of readdirSync(directory)) {
      if (name.startsWith('.')) continue; // .bin and pnpm's hoisted-linker metadata
      const pkg = join(directory, name);
      if (name.startsWith('@')) {
        scan(pkg);
        continue;
      }
      const id = packageId(inside(pkg));
      if (!allowed.has(id)) unexpected.push(`${id} (${relative(root, pkg)})`);
      const nested = join(pkg, 'node_modules');
      if (existsSync(nested)) scan(nested);
    }
  }
  scan(join(root, 'node_modules'));
  if (unexpected.length) {
    throw new Error(
      `Deployed packages outside the desktop production lockfile closure:\n${unexpected.sort().join('\n')}`
    );
  }
}

import { deepStrictEqual } from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import lock from '../runtime-deps/package-lock.json' with { type: 'json' };
import manifest from '../runtime-deps/package.json' with { type: 'json' };
import type { PackageTarget } from './package-helpers.ts';

type LockedPackage = { version: string; optional?: boolean; dev?: boolean };

export function runtimeInstallPlan(target: PackageTarget) {
  const { private: _private, description: _description, ...root } = manifest;
  deepStrictEqual(
    root,
    lock.packages[''],
    'runtime-deps/package-lock.json is out of sync with package.json'
  );
  const packages: Record<string, LockedPackage> = lock.packages;
  // npm 11's lock omits libc. Require the one binding shipped on this target and omit
  // other optionals (including musl on glibc and Pyright's optional fsevents on macOS).
  const binding = `@parcel/watcher-${target.id}${target.os === 'linux' ? '-glibc' : ''}`;
  const bindings: Record<string, string> =
    lock.packages['node_modules/@parcel/watcher'].optionalDependencies;
  const bindingVersion = bindings[binding];
  if (!bindingVersion || packages[`node_modules/${binding}`]?.version !== bindingVersion) {
    throw new Error(`Missing locked runtime binding: ${binding}`);
  }
  const expected = new Map(
    Object.entries(packages)
      .filter(
        ([path, pkg]) => path && !pkg.dev && (!pkg.optional || path === `node_modules/${binding}`)
      )
      .map(([path, pkg]) => [path, pkg.version])
  );
  return {
    manifest: {
      ...manifest,
      dependencies: { ...manifest.dependencies, [binding]: bindingVersion },
    },
    expected,
  };
}

/** Read the physical tree, not npm's hidden lock (which can survive missing or changed files). */
export function verifyRuntimeDependencies(artifact: string, expected: ReadonlyMap<string, string>) {
  const missing = new Map(expected);
  const errors: string[] = [];
  function walk(directory: string, scope = ''): void {
    for (const entry of readdirSync(join(artifact, directory), { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue; // .bin links and npm metadata
      const path = `${directory}/${entry.name}`;
      if (!entry.isDirectory()) {
        errors.push(`${path}: expected a package directory`);
        continue;
      }
      if (!scope && entry.name.startsWith('@')) {
        walk(path, `${entry.name}/`);
        continue;
      }
      const name = scope + entry.name;
      const pkg: { name: string; version: string } = JSON.parse(
        readFileSync(join(artifact, path, 'package.json'), 'utf8')
      );
      const version = expected.get(path);
      if (pkg.name !== name || pkg.version !== version || version === undefined) {
        errors.push(
          `${path}: expected ${version ? `${name}@${version}` : 'absent'}, found ${pkg.name}@${pkg.version}`
        );
      }
      missing.delete(path);
      if (existsSync(join(artifact, path, 'node_modules'))) walk(`${path}/node_modules`);
    }
  }
  walk('node_modules');
  for (const [path, version] of missing) errors.push(`${path}: missing (expected ${version})`);
  if (errors.length)
    throw new Error(`Runtime packages differ from lockfile:\n${errors.sort().join('\n')}`);
}

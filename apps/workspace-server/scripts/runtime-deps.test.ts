import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import server from '../package.json';
import lock from '../runtime-deps/package-lock.json';
import manifest from '../runtime-deps/package.json';
import { releaseTargets } from './package-helpers';
import { runtimeInstallPlan, verifyRuntimeDependencies } from './runtime-deps';

it('pins every runtime tarball to the npm registry with SHA-512 integrity', () => {
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === '') continue; // The root manifest is not a downloaded package.
    expect(entry, path).toMatchObject({
      integrity: expect.stringMatching(/^sha512-[A-Za-z0-9+/]{86}==$/),
      resolved: expect.stringMatching(/^https:\/\/registry\.npmjs\.org\/.+$/),
    });
  }
});

it.each(releaseTargets)('locks the direct dependencies and native binding for $id', (target) => {
  const { expected, manifest: staged } = runtimeInstallPlan(target);
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    expect(expected.get(`node_modules/${name}`)).toBe(version);
    expect(server.dependencies).toHaveProperty(name, version);
  }
  const binding = (
    {
      'darwin-arm64': '@parcel/watcher-darwin-arm64',
      'linux-arm64': '@parcel/watcher-linux-arm64-glibc',
      'linux-x64': '@parcel/watcher-linux-x64-glibc',
    } as const
  )[target.id];
  const bindingPath = `node_modules/${binding}` as const;
  expect([...expected.keys()].filter((p) => p.startsWith('node_modules/@parcel/watcher-'))).toEqual(
    [bindingPath]
  );
  expect(lock.packages[bindingPath]).toMatchObject({
    cpu: [target.arch],
    os: [target.os],
  });
  expect(expected.get(bindingPath)).toBe(manifest.dependencies['@parcel/watcher']);
  expect(staged.dependencies).toHaveProperty(binding, expected.get(bindingPath));
  expect(expected.has('node_modules/fsevents')).toBe(false);
});

const expected = new Map([
  ['node_modules/@scope/a', '1.0.0'],
  ['node_modules/@scope/a/node_modules/b', '2.1.0'],
  ['node_modules/b', '1.0.0'],
]);
let artifact: string;
function writePackage(path: string, version: string) {
  mkdirSync(join(artifact, path), { recursive: true });
  writeFileSync(
    join(artifact, path, 'package.json'),
    JSON.stringify({ name: path.split('node_modules/').at(-1), version })
  );
}
beforeEach(() => {
  artifact = mkdtempSync(join(tmpdir(), 'ws-runtime-test-'));
  for (const [path, version] of expected) writePackage(path, version);
});
afterEach(() => rmSync(artifact, { recursive: true, force: true }));

it('accepts a matching physical tree including a different nested version', () => {
  expect(() => verifyRuntimeDependencies(artifact, expected)).not.toThrow();
});

it('reports newer, extra and missing packages even if npm metadata says otherwise', () => {
  writePackage('node_modules/@scope/a/node_modules/b', '2.2.0');
  writePackage('node_modules/extra', '1.0.0');
  rmSync(join(artifact, 'node_modules/b'), { recursive: true });
  writeFileSync(
    join(artifact, 'node_modules/.package-lock.json'),
    JSON.stringify({ packages: Object.fromEntries(expected) })
  );
  expect(() => verifyRuntimeDependencies(artifact, expected)).toThrow(
    [
      'Runtime packages differ from lockfile:',
      'node_modules/@scope/a/node_modules/b: expected b@2.1.0, found b@2.2.0',
      'node_modules/b: missing (expected 1.0.0)',
      'node_modules/extra: expected absent, found extra@1.0.0',
    ].join('\n')
  );
});

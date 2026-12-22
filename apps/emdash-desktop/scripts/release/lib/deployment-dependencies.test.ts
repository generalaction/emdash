import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { verifyDeploymentDependencies } from './deployment-dependencies.ts';

let workspace: string;
let deploy: string;
function manifest(dir: string, name: string, version: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'emdash-deploy-'));
  deploy = join(workspace, 'stage');
  writeFileSync(
    join(workspace, 'pnpm-lock.yaml'),
    `
lockfileVersion: '9.0'
importers:
  apps/emdash-desktop:
    dependencies:
      '@emdash/ui': { specifier: 'workspace:*', version: 'link:../../packages/ui' }
    devDependencies:
      library: { specifier: '2', version: '2.0.0' }
  packages/ui:
    dependencies:
      alias: { specifier: 'npm:library@1', version: 'library@1.0.0(peer@1.0.0)' }
snapshots:
  library@1.0.0(peer@1.0.0):
    dependencies: { peer: '1.0.0' }
    optionalDependencies: { native: '3.0.0', 'other-platform': '3.0.0' }
  library@2.0.0: {}
  peer@1.0.0: {}
  native@3.0.0: {}
  other-platform@3.0.0: {}
`
  );
  manifest(join(workspace, 'packages/ui'), '@emdash/ui', '1.0.0');
  manifest(join(deploy, 'node_modules/@emdash/ui'), '@emdash/ui', '1.0.0');
  manifest(join(deploy, 'node_modules/alias'), 'library', '1.0.0');
  manifest(join(deploy, 'node_modules/peer'), 'peer', '1.0.0');
  manifest(join(deploy, 'node_modules/alias/node_modules/native'), 'native', '3.0.0');
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

it('accepts a hoisted production tree with workspace links in the lock, aliases and optional dependencies', () => {
  expect(() => verifyDeploymentDependencies(workspace, deploy)).not.toThrow();
});

it('lists every unexpected physical copy, including versions locked only for development', () => {
  manifest(join(deploy, 'node_modules/@emdash/ui/node_modules/library'), 'library', '2.0.0');
  manifest(join(deploy, 'node_modules/alias/node_modules/native'), 'native', '3.1.0');
  expect(() => verifyDeploymentDependencies(workspace, deploy)).toThrow(
    /library@2\.0\.0 \(node_modules[/\\]@emdash[/\\]ui[/\\]node_modules[/\\]library\)\nnative@3\.1\.0 \(node_modules[/\\]alias[/\\]node_modules[/\\]native\)/
  );
});

it('rejects a package directory that resolves back into the build workspace', () => {
  symlinkSync(join(workspace, 'packages/ui'), join(deploy, 'node_modules/escaped'), 'junction');
  expect(() => verifyDeploymentDependencies(workspace, deploy)).toThrow(
    /outside deployment.*escaped/
  );
});

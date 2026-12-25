import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isCoreHostSpecifier, isMainCoreFeatureSpecifier } from './core-host-boundaries.js';
import { runOxlint } from './run-oxlint.js';

const repoRoot = path.resolve(import.meta.dirname, '../../..');

test('classifies forbidden host and feature imports', () => {
  assert.equal(isCoreHostSpecifier('@main/lib/logger'), true);
  assert.equal(isCoreHostSpecifier('@renderer/lib/ui/button'), true);
  assert.equal(isCoreHostSpecifier('@emdash/shared/logger'), false);
  assert.equal(isMainCoreFeatureSpecifier('@core/features/tasks/node'), true);
  assert.equal(isMainCoreFeatureSpecifier('@core/primitives/tasks/api'), false);
});

test('reports both process-direction boundaries', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'emdash-core-host-boundaries-'));
  try {
    const coreRoot = path.join(tempRoot, 'src/core');
    const mainCoreRoot = path.join(tempRoot, 'src/main/core');
    const corePath = path.join(coreRoot, 'features/tasks/node/controller.ts');
    const mainCorePath = path.join(mainCoreRoot, 'tasks/task-service.ts');
    const configPath = path.join(tempRoot, '.oxlintrc.json');

    await mkdir(path.dirname(corePath), { recursive: true });
    await mkdir(path.dirname(mainCorePath), { recursive: true });
    await writeFile(
      configPath,
      JSON.stringify({
        plugins: ['eslint', 'typescript'],
        jsPlugins: [path.join(repoRoot, 'tooling/oxlint/index.js')],
        env: { node: true, es2020: true },
        rules: {
          'emdash/core-host-boundaries': [
            'error',
            {
              coreSrcRoot: coreRoot,
              mainCoreSrcRoot: mainCoreRoot,
            },
          ],
        },
      })
    );
    await writeFile(
      corePath,
      [
        "import { logger } from '@main/lib/logger';",
        "export { appState } from '@renderer/lib/stores/app-state';",
        "await import('@main/host/window');",
      ].join('\n')
    );
    await writeFile(
      mainCorePath,
      [
        "import { taskEvents } from '@core/features/tasks/node/events';",
        "export { projectEvents } from '@core/features/projects/node/events';",
        "await import('@core/features/workspaces/node/events');",
      ].join('\n')
    );

    const coreResult = await runOxlint(configPath, corePath);
    assert.notEqual(coreResult.code, 0);
    assert.match(coreResult.output, /emdash\(core-host-boundaries\)/);
    assert.match(coreResult.output, /@main\/lib\/logger/);
    assert.match(coreResult.output, /@renderer\/lib\/stores\/app-state/);
    assert.match(coreResult.output, /must not import host module '@main\/host\/window'/);

    const mainResult = await runOxlint(configPath, mainCorePath);
    assert.notEqual(mainResult.code, 0);
    assert.match(mainResult.output, /@core\/features\/tasks\/node\/events/);
    assert.match(mainResult.output, /@core\/features\/projects\/node\/events/);
    assert.match(mainResult.output, /feature slice '@core\/features\/workspaces\/node\/events'/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

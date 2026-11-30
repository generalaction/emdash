// Nx 24 does not export HashPlanInspector from its public package entrypoint. Keep this
// internal import isolated here so this regression test inspects the resolved hash plan.
import { HashPlanInspector } from 'nx/src/hasher/hash-plan-inspector.js';
import { createProjectGraphAsync } from 'nx/src/project-graph/project-graph.js';
import { expect, describe, it } from 'vitest';

const projects = ['@emdash/emdash-desktop', '@emdash/wire'] as const;
const dependencySource = 'packages/shared/src/logger/redact.ts';
const dependencyTestingSource = 'packages/shared/src/testing/index.ts';
const dependencyTest = 'packages/shared/src/concurrency/async-cache.test.ts';
const ownTestFiles = {
  '@emdash/emdash-desktop': 'apps/emdash-desktop/scripts/test-commands.test.ts',
  '@emdash/wire': 'packages/wire/src/api/channel.test.ts',
} as const;
const targets = ['build', 'typecheck', 'test', 'lint'] as const;

let graphPromise: ReturnType<typeof createProjectGraphAsync> | undefined;
let inspectorPromise: Promise<HashPlanInspector> | undefined;

function getProjectGraph() {
  graphPromise ??= createProjectGraphAsync({ exitOnError: true });
  return graphPromise;
}

async function getInspector(): Promise<HashPlanInspector> {
  inspectorPromise ??= (async () => {
    const graph = await getProjectGraph();
    const inspector = new HashPlanInspector(graph);
    await inspector.init();
    return inspector;
  })();
  return inspectorPromise;
}

async function inputsFor(project: string, target: string) {
  const plans = (await getInspector()).inspectTaskInputs({ project, target }, {});
  const inputs = plans[`${project}:${target}`];
  if (!inputs) throw new Error(`No Nx hash plan for ${project}:${target}`);
  return inputs;
}

async function filesFor(project: string, target: string): Promise<string[]> {
  return (await inputsFor(project, target)).files;
}

describe('Nx dependency inputs', () => {
  it('keeps dependency production inputs in the cached targets', async () => {
    for (const project of projects) {
      for (const target of targets) {
        const files = await filesFor(project, target);
        expect(files, `${project}:${target}`).toContain(dependencySource);
        expect(files, `${project}:${target}`).toContain(dependencyTestingSource);
        expect(files, `${project}:${target}`).not.toContain(dependencyTest);
      }
    }
  });

  it('keeps project-local tests only on checks that inspect them', async () => {
    for (const project of projects) {
      for (const target of targets) {
        const files = await filesFor(project, target);
        if (target === 'build') {
          expect(files, `${project}:${target}`).not.toContain(ownTestFiles[project]);
        } else {
          expect(files, `${project}:${target}`).toContain(ownTestFiles[project]);
        }
      }
    }
  });

  it('keeps format checks local to their project', async () => {
    for (const project of projects) {
      expect(await filesFor(project, 'format:check')).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^packages\/shared\//)])
      );
    }
  });

  it('hashes the desktop build environment inputs and ignored Vite env files', async () => {
    const { environment } = await inputsFor('@emdash/emdash-desktop', 'build');
    for (const variable of [
      'VITE_POSTHOG_KEY',
      'VITE_POSTHOG_HOST',
      'VITE_BUILD',
      'VITE_FEEDBACK_RELAY_URL',
      'VITE_WAITLIST_API_URL',
      'VITE_LOG_LEVEL',
    ]) {
      expect(environment, variable).toContain(variable);
    }

    const graph = await getProjectGraph();
    const buildInputs = graph.nodes['@emdash/emdash-desktop']?.data.targets?.build?.inputs ?? [];
    for (const envFile of ['.env', '.env.local', '.env.production', '.env.production.local']) {
      expect(buildInputs, envFile).toContainEqual({
        fileset: `{projectRoot}/${envFile}`,
        includeIgnored: true,
      });
    }
  });

  it('hashes lint and format configuration only for targets that use it', async () => {
    const project = '@emdash/emdash-desktop';
    const lintConfig = '.oxlintrc.json';
    const lintRule = expect.stringMatching(/^tooling\/oxlint\//);
    const formatConfig = '.oxfmtrc.json';

    expect(await filesFor(project, 'lint')).toEqual(expect.arrayContaining([lintConfig, lintRule]));
    expect(await filesFor(project, 'format:check')).toContain(formatConfig);
    expect(await filesFor('@emdash/theme', 'build')).toContain(formatConfig);

    for (const target of ['build', 'typecheck', 'test', 'lint', 'format:check']) {
      const files = await filesFor(project, target);
      if (target !== 'lint') {
        expect(files, target).not.toContain(lintConfig);
        expect(files, target).not.toEqual(expect.arrayContaining([lintRule]));
      }
      if (target !== 'format:check') expect(files, target).not.toContain(formatConfig);
    }
  });
});

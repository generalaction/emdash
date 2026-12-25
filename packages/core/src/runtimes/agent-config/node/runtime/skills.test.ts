import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { noopLogger } from '@emdash/shared/logger';
import { afterEach, describe, expect, it } from 'vitest';
import type { PluginFs } from '#primitives/plugin-fs/api';
import { createLocalPluginFs } from '#services/agent-plugins/api/plugins/helpers/local-plugin-fs';
import { createAgentConfigSkillsModel } from '../state/live-models';
import { AgentSkillsManager } from './skills';
import type { AgentConfigRuntimeDeps } from './types';

const SKILL_COUNT = 40;
const SKILL_READ_CONCURRENCY = 16;

describe('AgentSkillsManager skill reads', () => {
  let home: string | undefined;

  afterEach(async () => {
    if (home) await rm(home, { recursive: true, force: true });
    home = undefined;
  });

  it('limits concurrent skill reads while preserving entry order', async () => {
    home = await mkdtemp(path.join(tmpdir(), 'skills-concurrency-'));
    await mkdir(path.join(home, '.agentskills'), { recursive: true });

    const names = Array.from(
      { length: SKILL_COUNT },
      (_, index) => `skill-${String(index).padStart(2, '0')}`
    );
    await Promise.all(
      names.map(async (name) => {
        const folder = path.join(home!, '.agentskills', name);
        await mkdir(folder);
        await writeFile(folder + '/SKILL.md', `---\nname: ${name}\n---\n`);
      })
    );

    const localFs = createLocalPluginFs(home);
    const firstBatch: Array<{ name: string; resolve: () => void }> = [];
    let resolveFirstBatch!: () => void;
    const firstBatchReady = new Promise<void>((resolve) => {
      resolveFirstBatch = resolve;
    });
    let activeReads = 0;
    let peakReads = 0;
    const fs: PluginFs = {
      ...localFs,
      list: async (dirPath) => (dirPath === '.agentskills' ? [...names] : localFs.list(dirPath)),
      read: async (filePath) => {
        if (!filePath.endsWith('/SKILL.md')) return localFs.read(filePath);
        activeReads += 1;
        peakReads = Math.max(peakReads, activeReads);
        try {
          if (firstBatch.length < SKILL_READ_CONCURRENCY) {
            await new Promise<void>((resolve) => {
              firstBatch.push({ name: filePath.split('/')[1]!, resolve });
              if (firstBatch.length === SKILL_READ_CONCURRENCY) resolveFirstBatch();
            });
          }
          return await localFs.read(filePath);
        } finally {
          activeReads -= 1;
        }
      },
    };
    const deps = {
      agentHost: { fs, homeDir: home },
      logger: noopLogger,
    } as unknown as AgentConfigRuntimeDeps;

    const refresh = new AgentSkillsManager(deps, createAgentConfigSkillsModel()).refresh();
    await firstBatchReady;
    expect(peakReads).toBe(SKILL_READ_CONCURRENCY);
    const releasedNames: string[] = [];
    for (const read of [...firstBatch].reverse()) {
      releasedNames.push(read.name);
      read.resolve();
    }
    const skills = await refresh;

    expect(releasedNames).toEqual(names.slice(0, SKILL_READ_CONCURRENCY).reverse());
    expect(skills).toHaveLength(SKILL_COUNT);
    expect(skills.map((skill) => skill.installId)).toEqual(names);
  });

  it('skips an unreadable SKILL.md while listing readable skills', async () => {
    const fs: PluginFs = {
      list: async (path) => (path === '.agentskills' ? ['broken', 'working'] : []),
      read: async (path) => {
        if (path.includes('/broken/'))
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        return '---\nname: Working\ndescription: okay\n---\n';
      },
      write: async () => {},
      delete: async () => {},
      exists: async () => false,
    };
    const deps = {
      agentHost: { fs, homeDir: '/home/test' },
      logger: noopLogger,
    } as unknown as AgentConfigRuntimeDeps;

    const skills = await new AgentSkillsManager(deps, createAgentConfigSkillsModel()).refresh();

    expect(skills.map((skill) => skill.installId)).toEqual(['working']);
  });
});

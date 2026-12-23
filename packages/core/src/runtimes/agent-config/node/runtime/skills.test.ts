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
    let activeReads = 0;
    let peakReads = 0;
    const fs: PluginFs = {
      ...localFs,
      read: async (filePath) => {
        if (!filePath.endsWith('/SKILL.md')) return localFs.read(filePath);
        activeReads += 1;
        peakReads = Math.max(peakReads, activeReads);
        try {
          await new Promise((resolve) => setTimeout(resolve, 2));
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

    const skills = await new AgentSkillsManager(deps, createAgentConfigSkillsModel()).refresh();

    expect(peakReads).toBeLessThanOrEqual(SKILL_READ_CONCURRENCY);
    expect(skills).toHaveLength(SKILL_COUNT);
    expect(skills.map((skill) => skill.installId)).toEqual(names);
  });
});

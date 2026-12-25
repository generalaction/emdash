import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { noopLogger } from '@emdash/shared/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('keeps both skills.sh provenance records for concurrent installs', async () => {
    home = await mkdtemp(path.join(tmpdir(), 'skills-provenance-'));
    await mkdir(path.join(home, '.agentskills', '.emdash'), { recursive: true });
    const localFs = createLocalPluginFs(home);
    const fs: PluginFs = {
      ...localFs,
      write: async (filePath, content) => {
        if (filePath.endsWith('skillssh-installs.json'))
          await new Promise((resolve) => setTimeout(resolve, 5));
        await localFs.write(filePath, content);
      },
    };
    const deps = {
      agentHost: { fs, homeDir: home },
      logger: noopLogger,
    } as unknown as AgentConfigRuntimeDeps;
    const manager = new AgentSkillsManager(deps, createAgentConfigSkillsModel());

    await Promise.all(
      ['alpha', 'beta'].map((id) =>
        manager.installSkill({
          id,
          skillMdContent: `---\nname: ${id}\n---\n`,
          source: 'skillssh',
          sourceRef: `ref-${id}`,
          catalogSkillId: `catalog-${id}`,
          skillShPath: `skills/${id}`,
        })
      )
    );

    const records = JSON.parse(
      await readFile(path.join(home, '.agentskills/.emdash/skillssh-installs.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(Object.keys(records).sort()).toEqual(['alpha', 'beta']);
  });

  it('does not rewrite a damaged skills.sh provenance file while removing a local skill', async () => {
    home = await mkdtemp(path.join(tmpdir(), 'skills-provenance-damaged-'));
    await mkdir(path.join(home, '.agentskills/.emdash'), { recursive: true });
    await mkdir(path.join(home, '.agentskills/local'));
    await writeFile(path.join(home, '.agentskills/local/SKILL.md'), '---\nname: local\n---\n');
    const damaged = '{not-json';
    await writeFile(path.join(home, '.agentskills/.emdash/skillssh-installs.json'), damaged);
    const fs = createLocalPluginFs(home);
    const logger = { ...noopLogger, warn: vi.fn() };
    const deps = {
      agentHost: { fs, homeDir: home },
      logger,
    } as unknown as AgentConfigRuntimeDeps;
    const manager = new AgentSkillsManager(deps, createAgentConfigSkillsModel());

    await expect(manager.removeSkill('local')).resolves.toMatchObject({ success: true });
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentSkillsManager: ignoring damaged skills.sh provenance',
      expect.objectContaining({ path: expect.any(String) })
    );
    await expect(
      readFile(path.join(home, '.agentskills/.emdash/skillssh-installs.json'), 'utf8')
    ).resolves.toBe(damaged);
  });

  it('does not rewrite skills.sh provenance when removing an unlinked skill', async () => {
    home = await mkdtemp(path.join(tmpdir(), 'skills-provenance-missing-'));
    await mkdir(path.join(home, '.agentskills/.emdash'), { recursive: true });
    await mkdir(path.join(home, '.agentskills/local'));
    await writeFile(path.join(home, '.agentskills/local/SKILL.md'), '---\nname: local\n---\n');
    const records = JSON.stringify({
      other: { sourceRef: 'ref', catalogSkillId: 'id', skillShPath: 'path' },
    });
    await writeFile(path.join(home, '.agentskills/.emdash/skillssh-installs.json'), records);
    const fs = createLocalPluginFs(home);
    const deps = {
      agentHost: { fs, homeDir: home },
      logger: noopLogger,
    } as unknown as AgentConfigRuntimeDeps;
    const manager = new AgentSkillsManager(deps, createAgentConfigSkillsModel());

    await expect(manager.removeSkill('local')).resolves.toMatchObject({ success: true });
    await expect(
      readFile(path.join(home, '.agentskills/.emdash/skillssh-installs.json'), 'utf8')
    ).resolves.toBe(records);
  });
});

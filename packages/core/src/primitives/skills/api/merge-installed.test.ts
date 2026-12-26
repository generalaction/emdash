import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import {
  mergeSkillsInstalledState,
  normalizeSkillShPath,
  normalizeSkillShSkillId,
} from './merge-installed';
import type { CatalogIndex, CatalogSkill } from './types';

describe('mergeSkillsInstalledState', () => {
  it('marks catalog skills installed by id', () => {
    const merged = mergeSkillsInstalledState(catalog([skill({ id: 'git' })]), [
      skill({ id: 'git', installed: true, localPath: '/home/ada/.agentskills/git' }),
    ]);

    expect(merged.skills[0]).toMatchObject({
      id: 'git',
      installed: true,
      localPath: '/home/ada/.agentskills/git',
    });
  });

  it('matches Skills.sh catalog entries by pre-computed installId', () => {
    // The main-process catalog service pre-computes installId before sending to the renderer.
    const installId = 'skillssh-owner-repo-skills-react-ab12cd34';
    const merged = mergeSkillsInstalledState(
      catalog([
        skill({
          id: 'skillssh:owner/repo/skills/react',
          source: 'skillssh',
          sourceRef: 'owner/repo',
          catalogSkillId: 'react',
          skillShPath: 'skills/react',
          installId,
        }),
      ]),
      [
        skill({
          id: installId,
          installId,
          displayName: 'React Local',
          installed: true,
          localPath: `/home/ada/.agentskills/${installId}`,
        }),
      ]
    );

    expect(merged.skills[0]).toMatchObject({
      installed: true,
      installId,
      displayName: 'React Local',
    });
  });

  it('keeps the installed folder name when a Skills.sh install shares a catalog id', () => {
    // The host lists a Skills.sh install under its catalog skill id, with the folder it lives in
    // as installId. Uninstall needs that folder, and a bundled catalog entry has no installId.
    const installId = 'skillssh-anthropics-skills-pdf-3924e73e';
    const merged = mergeSkillsInstalledState(catalog([skill({ id: 'pdf', source: 'anthropic' })]), [
      skill({
        id: 'pdf',
        installId,
        source: 'skillssh',
        sourceRef: 'anthropics/skills',
        catalogSkillId: 'pdf',
        skillShPath: 'pdf',
        installed: true,
        localPath: `/home/ada/.agentskills/${installId}`,
      }),
    ]);

    expect(merged.skills).toHaveLength(1);
    expect(merged.skills[0]).toMatchObject({
      id: 'pdf',
      source: 'anthropic',
      installed: true,
      installId,
      localPath: `/home/ada/.agentskills/${installId}`,
    });
  });

  it('keeps the folder name of a Skills.sh skill installed under its legacy name', () => {
    // The catalog entry carries the current, hashed install name; the skill is in the old folder.
    const legacyInstallId = 'skillssh-owner-repo-react';
    const merged = mergeSkillsInstalledState(
      catalog([
        skill({
          id: 'skillssh:owner/repo/skills/react',
          source: 'skillssh',
          sourceRef: 'owner/repo',
          catalogSkillId: 'react',
          skillShPath: 'skills/react',
          installId: 'skillssh-owner-repo-skills-react-ab12cd34',
        }),
      ]),
      [
        skill({
          id: legacyInstallId,
          installId: legacyInstallId,
          source: 'local',
          installed: true,
          localPath: `/home/ada/.agentskills/${legacyInstallId}`,
        }),
      ]
    );

    expect(merged.skills).toHaveLength(1);
    expect(merged.skills[0]).toMatchObject({ installed: true, installId: legacyInstallId });
  });

  it('keeps local-only skills not present in the catalog', () => {
    const local = skill({ id: 'local-skill', installed: true, source: 'local' });
    const merged = mergeSkillsInstalledState(catalog([skill({ id: 'catalog-skill' })]), [local]);

    expect(merged.skills.map((entry) => entry.id)).toEqual(['catalog-skill', 'local-skill']);
  });
});

function catalog(skills: CatalogSkill[]): CatalogIndex {
  return { version: 1, lastUpdated: '2026-01-01T00:00:00.000Z', skills };
}

function skill(overrides: Partial<CatalogSkill>): CatalogSkill {
  return {
    id: 'skill',
    displayName: 'Skill',
    description: 'A skill',
    source: 'openai',
    frontmatter: { name: 'skill', description: 'A skill' },
    installed: false,
    ...overrides,
  };
}

describe('Skills.sh path normalisation', () => {
  it.each([
    ['skills/pdf', 'skills/pdf', 'pdf'],
    ['skills/pdf/', 'skills/pdf', 'pdf'],
    ['/skills/pdf//', 'skills/pdf', 'pdf'],
    ['skills/pdf/SKILL.md', 'skills/pdf', 'pdf'],
    ['skills\\pdf\\SKILL.md', 'skills/pdf', 'pdf'],
    ['\\skills\\pdf\\', 'skills/pdf', 'pdf'],
    ['pdf', 'pdf', 'pdf'],
    ['a//b', 'a//b', 'b'],
    ['skills/pdf/SKILL.md/', 'skills/pdf', 'pdf'],
    ['/SKILL.md', 'SKILL.md', ''],
    ['SKILL.md', 'SKILL.md', 'SKILL.md'],
    ['//', '', ''],
    ['', '', ''],
  ])('normalises %j', (input, path, skillId) => {
    expect(normalizeSkillShPath(input)).toBe(path);
    expect(normalizeSkillShSkillId(input)).toBe(skillId);
  });

  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it.each([
    ['normalizeSkillShPath', '/', normalizeSkillShPath],
    ['normalizeSkillShPath', '\\', normalizeSkillShPath],
    ['normalizeSkillShSkillId', '/', normalizeSkillShSkillId],
    ['normalizeSkillShSkillId', '\\', normalizeSkillShSkillId],
  ])(
    '%s handles a long %j run in linear time',
    (_name, separator, normalize) => {
      expect(normalizeSkillShPath(`a${separator.repeat(1_000)}b`)).toBe(`a${'/'.repeat(1_000)}b`);
      expect(normalizeSkillShSkillId(`a${separator.repeat(1_000)}b`)).toBe('b');
      const growth = measureGrowth((size) => normalize(`a${separator.repeat(size)}b`), {
        size: 1_000,
      });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );
});

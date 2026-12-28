import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import {
  mergeSkillsInstalledState,
  normalizeSkillShPath,
  normalizeSkillShSkillId,
  resolveSkillUninstallFolder,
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

  it('keeps local-only skills not present in the catalog', () => {
    const local = skill({ id: 'local-skill', installed: true, source: 'local' });
    const merged = mergeSkillsInstalledState(catalog([skill({ id: 'catalog-skill' })]), [local]);

    expect(merged.skills.map((entry) => entry.id)).toEqual(['catalog-skill', 'local-skill']);
  });

  it('keeps the folder and agent links of a Skills.sh install that shares a catalog id', () => {
    const agentLinks = { linked: ['~/.agents/skills'], skipped: [], failed: [] };
    const local = { ...skillShInstall('acme', 'a0771ab7'), agentLinks };
    const merged = mergeSkillsInstalledState(catalog([skill({ id: 'linear' })]), [local]);

    expect(merged.skills).toHaveLength(1);
    expect(merged.skills[0]).toMatchObject({
      id: 'linear',
      installed: true,
      installId: local.installId,
      localPath: local.localPath,
      agentLinks,
    });
  });

  it.each(['bare folder first', 'bare folder last'])(
    'lists every folder that shares a catalog id once, %s',
    (order) => {
      const hashed = [skillShInstall('acme', 'a0771ab7'), skillShInstall('other', 'b1882bc8')];
      const installed =
        order === 'bare folder first' ? [bareInstall(), ...hashed] : [...hashed, bareInstall()];
      const merged = mergeSkillsInstalledState(catalog([skill({ id: 'linear' })]), installed);

      // The catalog entry comes first and belongs to the folder it installs into.
      expect(merged.skills.map((entry) => [entry.installId, entry.localPath])).toEqual(
        [bareInstall(), ...hashed].map((entry) => [entry.installId, entry.localPath])
      );
      expect(merged.skills.every((entry) => entry.installed)).toBe(true);
    }
  );

  it('gives a Skills.sh install to its own catalog entry before one that only shares its id', () => {
    const local = skillShInstall('acme', 'a0771ab7');
    const merged = mergeSkillsInstalledState(
      catalog([skill({ id: 'linear' }), { ...local, id: 'skillssh:acme/tools/linear' }]),
      [local]
    );

    expect(merged.skills.map((entry) => [entry.id, entry.installed])).toEqual([
      ['linear', false],
      ['skillssh:acme/tools/linear', true],
    ]);
  });

  it('names the folder of an install that was listed without an installId', () => {
    const local = skill({
      id: 'notes',
      installed: true,
      localPath: '/home/ada/.agentskills/notes',
    });
    const merged = mergeSkillsInstalledState(catalog([]), [local]);

    expect(merged.skills[0]?.installId).toBe('notes');
  });
});

describe('resolveSkillUninstallFolder', () => {
  const bare = bareInstall();
  const hashed = skillShInstall('acme', 'a0771ab7');

  it('names the folder of the chosen installation, whichever others share its id', () => {
    expect(resolveSkillUninstallFolder(bare, [hashed, bare])).toBe('linear');
    expect(resolveSkillUninstallFolder(hashed, [hashed, bare])).toBe(hashed.installId);
  });

  it.each([
    ['is gone', bare, []],
    ['is gone and another install has its id', bare, [hashed]],
    ['moved', bare, [{ ...bare, localPath: '/elsewhere/.agentskills/linear' }]],
    ['is listed twice', bare, [bare, { ...bare }]],
    ['has no known folder', { ...bare, installId: undefined }, [bare]],
  ])('refuses an installation that %s', (_, target, installed) => {
    expect(resolveSkillUninstallFolder(target, installed)).toBeNull();
  });
});

function bareInstall(): CatalogSkill {
  return skill({
    id: 'linear',
    installId: 'linear',
    source: 'local',
    installed: true,
    localPath: '/home/ada/.agentskills/linear',
  });
}

/** A Skills.sh install as the skills runtime lists it: its id is the bare catalog skill id. */
function skillShInstall(owner: string, hash: string): CatalogSkill {
  const installId = `skillssh-${owner}-tools-linear-${hash}`;
  return skill({
    id: 'linear',
    installId,
    source: 'skillssh',
    sourceRef: `${owner}/tools`,
    catalogSkillId: 'linear',
    skillShPath: 'linear',
    installed: true,
    localPath: `/home/ada/.agentskills/${installId}`,
  });
}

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

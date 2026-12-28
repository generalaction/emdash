import { isOneOf, trimEndWhile, trimWhile } from '@emdash/shared/util';
import type { CatalogIndex, CatalogSkill } from './types';
import { isValidSkillName } from './validation';

/** The folder a listed skill is installed in. Unlike `id`, no two installed skills share it. */
export function getInstalledSkillFolder(skill: Pick<CatalogSkill, 'id' | 'installId'>): string {
  return skill.installId ?? skill.id;
}

/** Marks catalog skills as installed. Every installed folder yields exactly one installed entry. */
export function mergeSkillsInstalledState(
  catalog: CatalogIndex,
  installed: readonly CatalogSkill[]
): CatalogIndex {
  const seen = new Set<string>();
  const dedupedSkills = catalog.skills.filter((skill) => {
    if (seen.has(skill.id)) return false;
    seen.add(skill.id);
    return true;
  });

  const unmatched = new Map(installed.map((local) => [getInstalledSkillFolder(local), local]));
  const matches = new Map<string, CatalogSkill>();
  const match = (skill: CatalogSkill, local: CatalogSkill | undefined) => {
    if (!local) return;
    matches.set(skill.id, local);
    unmatched.delete(getInstalledSkillFolder(local));
  };

  // The folder a catalog skill installs into identifies it. A Skills.sh install can share the id of
  // an unrelated folder, so ids are compared only for what no folder name matched.
  for (const skill of dedupedSkills) {
    const folder = getSkillInstallNameCandidates(skill).find((name) => unmatched.has(name));
    if (folder !== undefined) match(skill, unmatched.get(folder));
  }
  const unmatchedById = new Map(
    [...unmatched.values()].reverse().map((local) => [local.id, local])
  );
  for (const skill of dedupedSkills) {
    if (!matches.has(skill.id)) match(skill, unmatchedById.get(skill.id));
  }

  const mergedSkills = dedupedSkills.map((skill): CatalogSkill => {
    const local = matches.get(skill.id);
    if (!local) {
      const installName = getSkillInstallNameCandidates(skill)[0] ?? skill.id;
      return {
        ...skill,
        installId: installName !== skill.id ? installName : skill.installId,
        installed: false,
      };
    }

    return {
      ...skill,
      installId: getInstalledSkillFolder(local),
      displayName: local.displayName || skill.displayName,
      description: local.description || skill.description,
      frontmatter: { ...skill.frontmatter, ...local.frontmatter },
      installed: true,
      localPath: local.localPath,
      skillMdContent: local.skillMdContent,
      agentLinks: local.agentLinks,
    };
  });

  for (const local of unmatched.values()) {
    mergedSkills.push({ ...local, installId: getInstalledSkillFolder(local) });
  }

  return { ...catalog, skills: mergedSkills };
}

/** What identifies the installation a user chose to uninstall. */
export type SkillUninstallTarget = Pick<CatalogSkill, 'installId' | 'localPath'>;

/**
 * The folder to remove for `target`, or null unless exactly one installed skill still is that
 * installation. The catalog id is never used: another installation can share it.
 */
export function resolveSkillUninstallFolder(
  target: SkillUninstallTarget,
  installed: readonly CatalogSkill[]
): string | null {
  const [local, ...others] = installed.filter(
    (candidate) =>
      getInstalledSkillFolder(candidate) === target.installId &&
      (target.localPath === undefined || candidate.localPath === target.localPath)
  );
  return local && others.length === 0 ? getInstalledSkillFolder(local) : null;
}

export function getSkillInstallNameCandidates(skill: CatalogSkill): string[] {
  if (skill.source !== 'skillssh' || !skill.sourceRef || !skill.catalogSkillId) return [skill.id];

  // installId is pre-computed by the main-process catalog service; use it directly here so
  // this module remains browser-safe (no node:crypto dependency).
  const installNames: string[] = skill.installId ? [skill.installId] : [skill.id];
  const legacyInstallName = getLegacySkillShInstallName(skill.sourceRef, skill.catalogSkillId);
  if (legacyInstallName && !installNames.includes(legacyInstallName)) {
    installNames.push(legacyInstallName);
  }
  return installNames;
}

// trimWhile/trimEndWhile, not /\/+$/: the end-anchored regex is quadratic on long slash
// runs, and these ids come from the skills.sh search API.
const isSlash = isOneOf('/');

export function normalizeSkillShPath(skillId: string): string {
  const normalized = trimWhile(skillId.replaceAll('\\', '/'), isSlash);
  return normalized.endsWith('/SKILL.md') ? normalized.slice(0, -'/SKILL.md'.length) : normalized;
}

export function normalizeSkillShSkillId(skillId: string): string {
  const normalized = trimEndWhile(skillId.replaceAll('\\', '/'), isSlash);
  const withoutSkillMd = normalized.endsWith('/SKILL.md')
    ? normalized.slice(0, -'/SKILL.md'.length)
    : normalized;
  return withoutSkillMd.split('/').at(-1) ?? '';
}

export function isSafeSkillShPath(skillPath: string): boolean {
  if (!skillPath || skillPath.startsWith('/')) return false;
  return !skillPath.split('/').some((part) => !part || part === '.' || part === '..');
}

function getLegacySkillShInstallName(sourceRef: string, catalogSkillId: string): string | null {
  const [owner, repo] = sourceRef.split('/');
  const installName = `skillssh-${owner}-${repo}-${normalizeSkillShSkillId(catalogSkillId)}`;
  return isValidSkillName(installName) ? installName : null;
}

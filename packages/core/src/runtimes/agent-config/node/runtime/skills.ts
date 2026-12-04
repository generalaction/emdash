import { basename, dirname, join, resolve } from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import {
  generateSkillMd,
  isSkillFolderName,
  isValidSkillName,
  parseFrontmatter,
  type CatalogSkill,
} from '#primitives/skills/api';
import type { AgentConfigSkillsError } from '#runtimes/agent-config/api';
import type { AgentConfigSkillsModel } from '#runtimes/agent-config/node/state/live-models';
import { publishLiveModelState } from '#runtimes/agent-config/node/state/live-models';
import type { PluginFs } from '#services/agent-plugins/api/plugins';
import type { AgentConfigRuntimeDeps } from './types';

const SKILLS_ROOT = '.agentskills';
const EMDASH_META = `${SKILLS_ROOT}/.emdash`;
const SKILLSH_INSTALLS_PATH = `${EMDASH_META}/skillssh-installs.json`;
/** Agents' own skill folders a skill is linked into; Claude Code's only when `~/.claude` exists. */
const AGENT_SKILL_DIRS = [
  { label: '~/.agents/skills', dir: '.agents/skills', requires: null },
  { label: '~/.claude/skills', dir: '.claude/skills', requires: '.claude' },
] as const;

type SkillInstallPayload = {
  id: string;
  installId?: string;
  skillMdContent: string;
  source?: CatalogSkill['source'];
  sourceRef?: string;
  catalogSkillId?: string;
  skillShPath?: string;
  iconUrl?: string;
};

type SkillShInstallRecord = {
  sourceRef: string;
  catalogSkillId: string;
  skillShPath: string;
};

export class AgentSkillsManager {
  private list: CatalogSkill[] = [];

  constructor(
    private readonly deps: AgentConfigRuntimeDeps,
    private readonly model: AgentConfigSkillsModel
  ) {}

  async initialize(): Promise<void> {
    await this.refresh();
  }

  async refresh(): Promise<CatalogSkill[]> {
    const installed = await getInstalledSkills(this.deps.agentHost.fs, this.deps.agentHost.homeDir);
    this.publish(installed);
    return installed;
  }

  async installSkill(
    payload: SkillInstallPayload
  ): Promise<Result<CatalogSkill[], AgentConfigSkillsError>> {
    const installId = payload.installId ?? payload.id;
    try {
      const dir = await writableSkillDirectory(this.deps.agentHost.fs, installId);
      if (!dir.success) return dir;
      await this.deps.agentHost.fs.write(`${dir.data}/SKILL.md`, payload.skillMdContent);
      if (
        payload.source === 'skillssh' &&
        payload.sourceRef &&
        payload.catalogSkillId &&
        payload.skillShPath
      ) {
        const installs = await readSkillShInstalls(this.deps.agentHost.fs);
        installs[installId] = {
          sourceRef: payload.sourceRef,
          catalogSkillId: payload.catalogSkillId,
          skillShPath: payload.skillShPath,
        };
        await writeSkillShInstalls(this.deps.agentHost.fs, installs);
      }
      return ok(await this.refresh());
    } catch (error) {
      return err(toIoError(error));
    }
  }

  async removeSkill(name: string): Promise<Result<CatalogSkill[], AgentConfigSkillsError>> {
    try {
      // Any listed skill can be removed, whatever its folder name. The name is one path segment, so
      // this deletes the child itself; for a symlink that is the link, never what it points to.
      if (!isSkillFolderName(name)) return err(invalidSkillName(name));
      await unlinkFromAgents(this.deps.agentHost.fs, name);
      await this.deps.agentHost.fs.delete(`${SKILLS_ROOT}/${name}`);
      const installs = await readSkillShInstalls(this.deps.agentHost.fs);
      if (installs[name]) {
        delete installs[name];
        await writeSkillShInstalls(this.deps.agentHost.fs, installs);
      }
      return ok(await this.refresh());
    } catch (error) {
      return err(toIoError(error));
    }
  }

  async createSkill(input: {
    name: string;
    description: string;
    content?: string;
  }): Promise<Result<CatalogSkill[], AgentConfigSkillsError>> {
    try {
      const dir = await writableSkillDirectory(this.deps.agentHost.fs, input.name);
      if (!dir.success) return dir;
      const existing = await this.deps.agentHost.fs.exists(`${dir.data}/SKILL.md`);
      if (existing) {
        return err({ type: 'invalid-state', message: `Skill "${input.name}" already exists` });
      }
      await this.deps.agentHost.fs.write(
        `${dir.data}/SKILL.md`,
        generateSkillMd(input.name, input.description, input.content)
      );
      return ok(await this.refresh());
    } catch (error) {
      return err(toIoError(error));
    }
  }

  private publish(list: CatalogSkill[]): void {
    const previous = this.list;
    this.list = list;
    publishLiveModelState(this.model.states.list, list, previous);
  }
}

/**
 * The directory to write the new or updated skill `name` into, relative to the plugin fs root.
 * Accepts only a valid skill name (`isValidSkillName`), and only when the directory does not exist
 * yet or its real path is a direct child of the real skills directory with the same name, so a
 * write never follows a link out of it. A file system that cannot resolve links gets no write.
 */
async function writableSkillDirectory(
  fs: PluginFs,
  name: string
): Promise<Result<string, AgentConfigSkillsError>> {
  if (!isValidSkillName(name)) return err(invalidSkillName(name));
  const dir = `${SKILLS_ROOT}/${name}`;
  return (await isInsideSkillsRoot(fs, dir, name)) ? ok(dir) : err(invalidSkillName(name));
}

/** True when `dir` (a child of the skills directory) does not exist or really is that child. */
async function isInsideSkillsRoot(fs: PluginFs, dir: string, name: string): Promise<boolean> {
  if (!fs.realpath) return false;
  const realDir = await fs.realpath(dir);
  if (realDir === null) return true;
  const realRoot = await fs.realpath(SKILLS_ROOT);
  return realRoot !== null && dirname(realDir) === realRoot && basename(realDir) === name;
}

/** A link target as an absolute path, without Windows' `\\?\` prefix. */
const linkPath = (target: string) => resolve(target.replace(/^\\\\\?\\/, ''));

/**
 * Links the skill `name` into the agents' skill folders. An entry that is not our link stays as it
 * is (reported as skipped); our stale link (to another entry of the skills directory) is replaced.
 */
async function linkIntoAgents(fs: PluginFs, realRoot: string, name: string) {
  const result = { linked: [] as string[], skipped: [] as string[] };
  for (const { label, dir, requires } of AGENT_SKILL_DIRS) {
    if (requires && !(await fs.exists(requires))) continue;
    const path = `${dir}/${name}`;
    const current = await fs.readlink!(path);
    const ours = current !== null && linkPath(current) === join(realRoot, name);
    const stale = current !== null && !ours && dirname(linkPath(current)) === realRoot;
    if (!ours && (stale || (current === null && !(await fs.exists(path))))) {
      if (stale) await fs.delete(path);
      // A link that cannot be made leaves the skill installed and this location skipped.
      await fs.symlink!(join(realRoot, name), path).catch(() => result.skipped.push(label));
    } else if (!ours) result.skipped.push(label);
    if (!result.skipped.includes(label)) result.linked.push(label);
  }
  return result;
}

/** Deletes the agent-folder links that are ours for `name`, and nothing else. */
async function unlinkFromAgents(fs: PluginFs, name: string): Promise<void> {
  const realRoot = fs.realpath && fs.readlink ? await fs.realpath(SKILLS_ROOT) : null;
  for (const { dir } of realRoot ? AGENT_SKILL_DIRS : []) {
    const current = await fs.readlink!(`${dir}/${name}`);
    if (current !== null && linkPath(current) === join(realRoot!, name)) {
      await fs.delete(`${dir}/${name}`);
    }
  }
}

function invalidSkillName(name: string): AgentConfigSkillsError {
  return { type: 'invalid-state', message: `Invalid skill name: "${name}"` };
}

function toIoError(error: unknown): AgentConfigSkillsError {
  return { type: 'io', message: error instanceof Error ? error.message : String(error) };
}

async function getInstalledSkills(fs: PluginFs, homeDir: string): Promise<CatalogSkill[]> {
  const entries = await fs.list(SKILLS_ROOT);
  const provenance = await readSkillShInstalls(fs);
  // Listing also adds missing agent links, so skills installed earlier reach the agents too.
  const realRoot = fs.realpath && fs.readlink && fs.symlink ? await fs.realpath(SKILLS_ROOT) : null;
  const skills: CatalogSkill[] = [];
  for (const entry of entries) {
    if (!isSkillFolderName(entry)) continue;
    const dir = `${SKILLS_ROOT}/${entry}`;
    // A skill's SKILL.md is read even through a link, whether the folder or the file is the link;
    // writes and deletes never follow links.
    const content = await fs.read(`${dir}/SKILL.md`);
    if (!content) continue;
    const parsed = parseFrontmatter(content);
    const source = provenance[entry] ? 'skillssh' : 'local';
    const record = provenance[entry];
    skills.push({
      id: record?.catalogSkillId ?? entry,
      installId: entry,
      displayName: parsed.frontmatter.name || entry,
      description: parsed.frontmatter.description || '',
      source,
      sourceRef: record?.sourceRef,
      catalogSkillId: record?.catalogSkillId,
      skillShPath: record?.skillShPath,
      skillMdContent: content,
      frontmatter: parsed.frontmatter,
      installed: true,
      localPath: `${homeDir}/${SKILLS_ROOT}/${entry}`,
      agentLinks:
        realRoot && isValidSkillName(entry) ? await linkIntoAgents(fs, realRoot, entry) : undefined,
    });
  }
  return skills;
}

async function readSkillShInstalls(fs: PluginFs): Promise<Record<string, SkillShInstallRecord>> {
  const raw = await fs.read(SKILLSH_INSTALLS_PATH);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, SkillShInstallRecord>;
  } catch {
    return {};
  }
}

async function writeSkillShInstalls(
  fs: PluginFs,
  records: Record<string, SkillShInstallRecord>
): Promise<void> {
  await fs.write(SKILLSH_INSTALLS_PATH, JSON.stringify(records, null, 2));
}

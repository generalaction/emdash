import { basename, dirname } from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import {
  generateSkillMd,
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
      const dir = await skillDirectory(this.deps.agentHost.fs, installId);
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
      const dir = await skillDirectory(this.deps.agentHost.fs, name);
      if (!dir.success) return dir;
      await this.deps.agentHost.fs.delete(dir.data);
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
      const dir = await skillDirectory(this.deps.agentHost.fs, input.name);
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
 * The directory of the skill `name`, relative to the plugin fs root. Accepts only a name that is
 * one plain path segment (`isValidSkillName`), and, where the fs can resolve links, only when the
 * directory's real path is a direct child of the real skills directory. Every operation that
 * reads, writes or deletes a skill by name goes through here first.
 */
async function skillDirectory(
  fs: PluginFs,
  name: string
): Promise<Result<string, AgentConfigSkillsError>> {
  const invalid = err({ type: 'invalid-state' as const, message: `Invalid skill name: "${name}"` });
  if (!isValidSkillName(name)) return invalid;
  const dir = `${SKILLS_ROOT}/${name}`;
  if (!fs.realpath) return ok(dir);
  const realDir = await fs.realpath(dir);
  if (realDir === null) return ok(dir);
  const realRoot = await fs.realpath(SKILLS_ROOT);
  if (realRoot === null || dirname(realDir) !== realRoot || basename(realDir) !== name) {
    return invalid;
  }
  return ok(dir);
}

function toIoError(error: unknown): AgentConfigSkillsError {
  return { type: 'io', message: error instanceof Error ? error.message : String(error) };
}

async function getInstalledSkills(fs: PluginFs, homeDir: string): Promise<CatalogSkill[]> {
  const entries = await fs.list(SKILLS_ROOT);
  const provenance = await readSkillShInstalls(fs);
  const skills: CatalogSkill[] = [];
  for (const entry of entries) {
    if (entry === '.emdash') continue;
    const dir = await skillDirectory(fs, entry);
    if (!dir.success) continue;
    const content = await fs.read(`${dir.data}/SKILL.md`);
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

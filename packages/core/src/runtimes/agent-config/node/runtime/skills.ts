import { basename, dirname, join } from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import { createConcurrencyLimiter } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import {
  generateSkillMd,
  isSkillFolderName,
  skillNameProblem,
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
const SKILL_READ_CONCURRENCY = 16;
const SKILL_READ_LIMITER = createConcurrencyLimiter(SKILL_READ_CONCURRENCY);
const NEVER_ABORTED = new AbortController().signal;
const EMDASH_META = `${SKILLS_ROOT}/.emdash`;
const SKILLSH_INSTALLS_PATH = `${EMDASH_META}/skillssh-installs.json`;
/** Agents' own skill folders a skill is linked into; Claude Code's only when `~/.claude` exists. */
const AGENT_SKILL_DIRS = [
  { label: '~/.agents/skills', dir: '.agents/skills', requires: null },
  { label: '~/.claude/skills', dir: '.claude/skills', requires: '.claude' },
] as const;
type AgentDir = (typeof AGENT_SKILL_DIRS)[number];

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
  private refreshQueue: Promise<void> = Promise.resolve();
  private skillShInstallsQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: AgentConfigRuntimeDeps,
    private readonly model: AgentConfigSkillsModel
  ) {}

  async initialize(): Promise<void> {
    await this.refresh();
  }

  async refresh(): Promise<CatalogSkill[]> {
    const run = this.refreshQueue.then(() => this.refreshNow());
    this.refreshQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async refreshNow(): Promise<CatalogSkill[]> {
    const installed = await getInstalledSkills(
      this.deps.agentHost.fs,
      this.deps.agentHost.homeDir,
      this.deps.logger
    );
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
        await this.updateSkillShInstalls((installs) => {
          installs[installId] = {
            sourceRef: payload.sourceRef!,
            catalogSkillId: payload.catalogSkillId!,
            skillShPath: payload.skillShPath!,
          };
          return true;
        });
      }
      return ok(await this.refresh());
    } catch (error) {
      return err(toIoError(error));
    }
  }

  async removeSkill(
    name: string
  ): Promise<Result<{ skills: CatalogSkill[]; notice?: string }, AgentConfigSkillsError>> {
    try {
      // Any listed skill can be removed, whatever its folder name. The name is one path segment, so
      // this deletes the child itself; for a symlink that is the link, never what it points to.
      if (!isSkillFolderName(name)) return err(invalidSkillName(name));
      const realRoot = await linkRoot(this.deps.agentHost.fs);
      await this.deps.agentHost.fs.delete(`${SKILLS_ROOT}/${name}`);
      const unlinkFailed = realRoot
        ? await removeOrphanLinks(this.deps.agentHost.fs, realRoot, [name])
        : [];
      await this.updateSkillShInstalls((installs) => {
        if (!(name in installs)) return false;
        delete installs[name];
        return true;
      });
      const notice = unlinkFailed.length
        ? `Could not remove its link in ${unlinkFailed.join(' and ')}.`
        : undefined;
      return ok({ skills: await this.refresh(), notice });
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

  private updateSkillShInstalls(
    update: (installs: Record<string, SkillShInstallRecord>) => boolean
  ): Promise<void> {
    const run = this.skillShInstallsQueue.then(async () => {
      const installs = await readSkillShInstalls(this.deps.agentHost.fs);
      if (!installs) {
        this.deps.logger.warn('AgentSkillsManager: ignoring damaged skills.sh provenance', {
          path: SKILLSH_INSTALLS_PATH,
        });
        return;
      }
      if (update(installs)) await writeSkillShInstalls(this.deps.agentHost.fs, installs);
    });
    this.skillShInstallsQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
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

/**
 * A link in an agent folder is ours only when its target, read without following it, is the exact
 * string we write: the resolved skills directory joined with the same name. On Windows the
 * comparison ignores a `\\?\` prefix, `/` versus `\` and letter case, because `readlink` and
 * `realpath` can spell the same absolute path differently there. A relative target, a trailing
 * separator, `//` or `/./` is never ours, nor is a link written before the store moved.
 */
function isOurLink(target: string | null, realRoot: string, name: string): boolean {
  return target !== null && samePath(target, join(realRoot, name));
}

const NETWORK = 'the skills folder is on a network path';

/** A Windows network path: `\\server\share`, `//server/share`, `\\?\UNC\…`, `\\.\UNC\…`, `\??\UNC\…`. */
function isNetworkPath(p: string): boolean {
  return (
    /^(?:[\\/]{2}[?.][\\/]|\\\?\?\\)UNC[\\/]/i.test(p) || /^[\\/]{2}(?![?.][\\/])[^\\/]/.test(p)
  );
}

function samePath(a: string, b: string): boolean {
  if (process.platform !== 'win32') return a === b;
  const plain = (p: string) =>
    p
      .replace(/^\\\\\?\\/, '')
      .replaceAll('/', '\\')
      .toLowerCase();
  return plain(a) === plain(b);
}

/** Whether the link at `path` leads to the skill (a junction to a network path does not). */
async function leadsToSkill(fs: PluginFs, path: string, skill: string | null): Promise<boolean> {
  const link = await fs.realpath!(path).catch(() => null);
  return link !== null && skill !== null && samePath(link, skill);
}

const errorCode = (error: unknown) => String((error as { code?: unknown })?.code ?? 'error');

/**
 * Links `name` at `path`: true when our link is there and leads to the skill, false when something
 * else is there (kept). An entry that vanishes between two reads (another listing removing a link
 * it just made) is tried once more. A link that does not lead to the skill throws; one made just
 * now is removed again.
 */
async function linkOne(
  fs: PluginFs,
  realRoot: string,
  name: string,
  path: string,
  retry = true,
  resolveSkillPath = createSkillPathResolver(fs, name)
): Promise<boolean> {
  const gone = async (seen: string | null) => retry && seen === null && !(await fs.exists(path));
  const current = await fs.readlink!(path);
  let made = false;
  if (current === null && !(await fs.exists(path))) {
    // Windows cannot follow a junction to a network path, so none is made there.
    if (isNetworkPath((await resolveSkillPath(true)) ?? '')) {
      throw Object.assign(new Error(NETWORK), { code: NETWORK });
    }
    const result = await fs.symlink!(join(realRoot, name), path).then(
      () => true,
      async (error: unknown) => {
        // Another listing may have made the same link just now.
        const seen = await fs.readlink!(path);
        // A concurrent listing may have created our link first. It is still linked from this
        // operation's point of view, so report success rather than classifying our own link as
        // skipped.
        if (isOurLink(seen, realRoot, name)) return false;
        if (await gone(seen)) return null;
        throw error;
      }
    );
    if (result === null) return linkOne(fs, realRoot, name, path, false, resolveSkillPath);
    made = result;
  } else {
    const seen = current ?? (await fs.readlink!(path));
    if (!isOurLink(seen, realRoot, name)) {
      return (await gone(seen))
        ? linkOne(fs, realRoot, name, path, false, resolveSkillPath)
        : false;
    }
  }
  if (!(await leadsToSkill(fs, path, await resolveSkillPath()))) {
    let code = 'link does not resolve';
    if (made)
      await fs.removeLink!(path).catch(
        (e: unknown) => (code += `; removing it failed: ${errorCode(e)}`)
      );
    throw Object.assign(new Error(code), { code });
  }
  return true;
}

/** Links `name` into `dirs`; anything else at the path is kept (skipped), failures are reported. */
async function linkIntoAgents(fs: PluginFs, realRoot: string, name: string, dirs: AgentDir[]) {
  const resolveSkillPath = createSkillPathResolver(fs, name);
  const results = await Promise.all(
    dirs.map(async ({ label, dir }) => {
      try {
        const linked = await linkOne(fs, realRoot, name, `${dir}/${name}`, true, resolveSkillPath);
        return { label, linked, failed: undefined };
      } catch (error) {
        const code = errorCode(error);
        return { label, linked: false, failed: code === 'EEXIST' ? undefined : code };
      }
    })
  );
  return results.reduce(
    (result, { label, linked, failed }) => {
      if (failed) result.failed.push(`${label} (${failed})`);
      else if (linked) result.linked.push(label);
      else result.skipped.push(label);
      return result;
    },
    { linked: [] as string[], skipped: [] as string[], failed: [] as string[] }
  );
}

function createSkillPathResolver(
  fs: PluginFs,
  name: string
): (strict?: boolean) => Promise<string | null> {
  let attempted = false;
  let value: string | null = null;
  let failure: unknown;
  let pending: Promise<void> | undefined;
  return async (strict = false) => {
    if (!attempted) {
      attempted = true;
      pending = fs.realpath!(`${SKILLS_ROOT}/${name}`).then(
        (resolved) => {
          value = resolved;
        },
        (error: unknown) => {
          failure = error;
        }
      );
    }
    await pending;
    if (failure && strict) throw failure;
    return value;
  };
}

/**
 * Removes our links (only those) whose skill is no longer in the skills directory, by name or for
 * every entry of the agent folders. A skill is gone only when the skills directory was listed
 * without error and has no entry of that name (in any case): an error or doubt, such as a store
 * the user may not list, leaves every link alone. Returns the places where removing failed.
 */
async function removeOrphanLinks(fs: PluginFs, realRoot: string, names?: string[]) {
  const failed: string[] = [];
  const stored = () =>
    fs.readdir!(SKILLS_ROOT).then(
      (entries) => new Set(entries.map((e) => e.toLowerCase())),
      () => null
    );
  const listed = await stored();
  for (const { label, dir } of listed ? AGENT_SKILL_DIRS : []) {
    for (const name of names ?? (await fs.list(dir))) {
      try {
        if (listed!.has(name.toLowerCase())) continue;
        if (!isOurLink(await fs.readlink!(`${dir}/${name}`), realRoot, name)) continue;
        // Listed again just before removing: a skill installed meanwhile has its entry by now.
        if ((await stored())?.has(name.toLowerCase()) ?? true) continue;
        await fs.removeLink!(`${dir}/${name}`);
      } catch (error) {
        failed.push(`${label} (${errorCode(error)})`);
      }
    }
  }
  return failed;
}

/** The resolved skills directory when this file system can make and remove links, else null. */
async function linkRoot(fs: PluginFs): Promise<string | null> {
  if (!fs.realpath || !fs.readlink || !fs.symlink || !fs.removeLink || !fs.readdir) return null;
  return fs.realpath(SKILLS_ROOT).catch(() => null);
}

function invalidSkillName(name: string): AgentConfigSkillsError {
  const reserved = skillNameProblem(name) === 'This name is reserved by Windows.';
  const reason = reserved ? ' (reserved by Windows)' : '';
  return { type: 'invalid-state', message: `Invalid skill name: "${name}"${reason}` };
}

function toIoError(error: unknown): AgentConfigSkillsError {
  return { type: 'io', message: error instanceof Error ? error.message : String(error) };
}

async function getInstalledSkills(
  fs: PluginFs,
  homeDir: string,
  logger?: Logger
): Promise<CatalogSkill[]> {
  const entries = await fs.list(SKILLS_ROOT);
  const provenance = (await readSkillShInstalls(fs)) ?? {};
  // Listing also adds missing agent links, so skills installed earlier reach the agents too.
  const realRoot = await linkRoot(fs);
  const hasClaude = realRoot !== null && (await fs.exists('.claude').catch(() => false));
  const dirs = AGENT_SKILL_DIRS.filter((d) => !d.requires || hasClaude);
  const skills: CatalogSkill[] = [];
  const records = await Promise.all(
    entries.map(async (entry) => {
      if (!isSkillFolderName(entry)) return null;
      try {
        const content = await SKILL_READ_LIMITER.run(NEVER_ABORTED, () =>
          fs.read(`${SKILLS_ROOT}/${entry}/SKILL.md`)
        );
        if (!content) return null;
        return { entry, content, parsed: parseFrontmatter(content), record: provenance[entry] };
      } catch (error) {
        logger?.warn('AgentSkillsManager: failed to read skill', { entry, error: String(error) });
        return null;
      }
    })
  );
  for (const item of records) {
    if (!item) continue;
    const { entry, content, parsed, record } = item;
    const source = provenance[entry] ? 'skillssh' : 'local';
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
        realRoot && isValidSkillName(entry)
          ? await linkIntoAgents(fs, realRoot, entry, dirs)
          : undefined,
    });
  }
  if (realRoot) await removeOrphanLinks(fs, realRoot).catch(() => {});
  return skills;
}

async function readSkillShInstalls(
  fs: PluginFs
): Promise<Record<string, SkillShInstallRecord> | null> {
  const raw = await fs.read(SKILLSH_INSTALLS_PATH);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, SkillShInstallRecord>)
      : null;
  } catch {
    return null;
  }
}

async function writeSkillShInstalls(
  fs: PluginFs,
  records: Record<string, SkillShInstallRecord>
): Promise<void> {
  await fs.write(SKILLSH_INSTALLS_PATH, JSON.stringify(records, null, 2));
}

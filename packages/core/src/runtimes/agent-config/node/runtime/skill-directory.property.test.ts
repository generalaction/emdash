/**
 * Property tests: skill operations act only on a direct child of the skills directory, and every
 * skill folder in it is listed and removable.
 *
 * The skills directory is `~/.agentskills`, a plain folder or a link the user placed to a folder
 * elsewhere (a dotfiles repository); its resolved location is the boundary. Both kinds are tested.
 *
 * Safety law, for every string used as a skill name and every operation that takes one (install,
 * create, remove), against a real temporary home under `os.tmpdir()` holding other skills, a
 * folder link, a link to an empty folder, a SKILL.md that is a file link, an empty SKILL.md, and
 * canary files and directories beside, above and beyond the skills directory:
 * - nothing but the skill's own folder `<skills directory>/<name>` changes (a link there counts
 *   as the link itself);
 * - nothing beyond the skills directory is read, except a direct child's own SKILL.md, which is
 *   read even through a link, whether the folder or the file is the link, and the entry names of
 *   the agents' skill folders;
 * - install and create accept only a valid new name (`isValidSkillName`) whose folder is not a
 *   link; remove accepts any one-segment folder name (not empty, `.emdash`, no separator or NUL,
 *   not ending in a dot or a space, and no unpaired UTF-16 surrogate); a rejected name changes nothing.
 * Compatibility law, for every set of folders in the skills directory (any such one-segment name,
 * plain or a link to a folder outside): every folder with a non-empty SKILL.md is listed with the
 * name and description from it, and removing the listed skills removes exactly those folders (for
 * a link, only the link).
 */
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { noopLogger } from '@emdash/shared/logger';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PluginFs } from '#primitives/plugin-fs/api';
import { isSkillFolderName, isValidSkillName } from '#primitives/skills/api';
import { createLocalPluginFs } from '#services/agent-plugins/api/plugins/helpers/local-plugin-fs';
import { createAgentConfigSkillsModel } from '../state/live-models';
import { AgentSkillsManager } from './skills';
import type { AgentConfigRuntimeDeps } from './types';

// Real I/O per run: the time limit follows the configured run count (agents/workflows/testing.md).
const timeout = Math.max(
  15_000,
  (process.platform === 'win32' ? 250 : 30) * (fc.readConfigureGlobal().numRuns ?? 100)
);
const interrupt = { interruptAfterTimeLimit: timeout * 0.8, markInterruptAsFailure: true };

const LINKED = 'linked';
const EMPTY_LINK = 'emptylink';
const FILE_LINK = 'filelink';
const EMPTY_MD = 'emptymd';
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const validName = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}[a-z0-9]$/).filter(isValidSkillName);
const skillName = fc.oneof(
  validName,
  // Names that are not a single direct child, and the linked folders of the fixture.
  fc.constantFrom(LINKED, EMPTY_LINK, FILE_LINK, '..', ''),
  fc.constantFrom(
    '',
    '.',
    '..',
    '../..',
    '../outside',
    '../../outside/canary.txt',
    '/tmp',
    'a/b',
    'a/../..',
    'a\\..\\..',
    'a\u0000b',
    '.agentskills',
    '.emdash',
    'existing',
    LINKED,
    EMPTY_LINK,
    FILE_LINK,
    EMPTY_MD,
    '.. ',
    '. ',
    'abc.',
    'abc ',
    'A',
    'x'.repeat(65)
  ),
  fc.tuple(fc.constantFrom('..', '.', '', 'x'), validName).map(([a, b]) => `${a}/${b}`),
  fc.string({ maxLength: 8 }),
  fc.string({ unit: 'binary', maxLength: 6 })
);

let base: string;
let counter = 0;
beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'skill-dir-prop-'));
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

/**
 * root/
 *   above.txt                       canary above the home
 *   outside/canary.txt, outside/linkdir/SKILL.md   canaries outside the home
 *   home/notes.txt                  canary beside the skills directory
 *   home/.agentskills.bak/SKILL.md  canary sibling directory
 *   home/.agentskills/existing/SKILL.md
 *   home/.agentskills/linked -> ../../outside/linkdir            (folder link)
 *   home/.agentskills/emptylink -> ../../outside/emptydir        (link to an empty folder)
 *   home/.agentskills/filelink/SKILL.md -> outside/file-skill.md (file link)
 *   home/.agentskills/emptymd/SKILL.md                           (0 bytes, not listed)
 */
/**
 * Adds the fixture's skills that `skills` does not hold yet: `existing`, the folder link, the
 * link to an empty folder, the file link and the empty SKILL.md.
 */
async function addFixedSkills(skills: string): Promise<void> {
  const present = new Set(await readdir(skills).catch(() => [] as string[]));
  await Promise.all([
    present.has('existing')
      ? undefined
      : mkdir(path.join(skills, 'existing'), { recursive: true }).then(() =>
          writeFile(path.join(skills, 'existing', 'SKILL.md'), '---\nname: existing\n---\n')
        ),
    present.has(LINKED)
      ? undefined
      : symlink(path.join('..', '..', 'outside', 'linkdir'), path.join(skills, LINKED)),
    present.has(EMPTY_LINK)
      ? undefined
      : symlink(path.join('..', '..', 'outside', 'emptydir'), path.join(skills, EMPTY_LINK)),
    present.has(FILE_LINK)
      ? undefined
      : mkdir(path.join(skills, FILE_LINK), { recursive: true }).then(() =>
          symlink(
            path.join('..', '..', '..', 'outside', 'file-skill.md'),
            path.join(skills, FILE_LINK, 'SKILL.md')
          )
        ),
    present.has(EMPTY_MD)
      ? undefined
      : mkdir(path.join(skills, EMPTY_MD), { recursive: true }).then(() =>
          writeFile(path.join(skills, EMPTY_MD, 'SKILL.md'), '')
        ),
  ]);
}

/**
 * A home whose skills directory is either a plain folder (`home/.agentskills`) or, with
 * `linkedRoot`, a link to `dotfiles/skills` beside the home, as when skills are kept in a
 * dotfiles repository. `skillsRel` is the skills directory's real path relative to `root`.
 */
async function makeHome(linkedRoot = false, withClaude = true) {
  const root = path.join(base, `r${counter++}`);
  const home = path.join(root, 'home');
  const skillsRel = linkedRoot
    ? path.join('dotfiles', 'skills')
    : path.join('home', '.agentskills');
  const skills = path.join(root, skillsRel);
  await mkdir(path.join(skills, '.emdash'), { recursive: true });
  if (linkedRoot) {
    await mkdir(home, { recursive: true });
    await symlink(path.join('..', 'dotfiles', 'skills'), path.join(home, '.agentskills'));
  }
  await mkdir(path.join(home, '.agentskills.bak'), { recursive: true });
  await mkdir(path.join(root, 'outside', 'linkdir'), { recursive: true });
  await writeFile(path.join(root, 'above.txt'), 'above');
  await writeFile(path.join(root, 'outside', 'canary.txt'), 'outside');
  await writeFile(path.join(root, 'outside', 'linkdir', 'SKILL.md'), '---\nname: linked\n---\n');
  await writeFile(path.join(home, 'notes.txt'), 'notes');
  await writeFile(path.join(home, '.agentskills.bak', 'SKILL.md'), 'backup');
  await mkdir(path.join(root, 'outside', 'emptydir'), { recursive: true });
  await writeFile(
    path.join(root, 'outside', 'file-skill.md'),
    '---\nname: file skill\ndescription: linked file\n---\n'
  );
  await writeFile(path.join(skills, '.emdash', 'skillssh-installs.json'), '{}');
  await addFixedSkills(skills);
  // Agent folders: users' own skills, a same-named user skill, a link elsewhere and a user's link
  // into the skills directory under another name (both foreign: never changed).
  const realSkills = await realpath(skills);
  const claude = path.join(home, '.claude', 'skills');
  const agents = path.join(home, '.agents', 'skills');
  if (withClaude) {
    await mkdir(path.join(claude, 'user-own'), { recursive: true });
    await writeFile(path.join(claude, 'user-own', 'SKILL.md'), 'user skill');
    await mkdir(path.join(claude, 'existing'), { recursive: true });
    await writeFile(path.join(claude, 'existing', 'SKILL.md'), 'user existing');
  }
  await mkdir(path.join(agents, 'agents-own'), { recursive: true });
  await writeFile(path.join(agents, 'agents-own', 'SKILL.md'), 'agents skill');
  await symlink(path.join(root, 'outside', 'linkdir'), path.join(agents, LINKED));
  await symlink(path.join(realSkills, 'gone'), path.join(agents, FILE_LINK));
  const reads: string[] = [];
  const deps = {
    agentHost: { fs: recordingFs(createLocalPluginFs(home), reads), homeDir: home },
    logger: noopLogger,
  } as unknown as AgentConfigRuntimeDeps;
  const manager = new AgentSkillsManager(deps, createAgentConfigSkillsModel());
  // Listing adds the missing agent links; the laws below start from that state.
  await manager.refresh();
  reads.length = 0;
  return { root, home, skillsRel, realSkills, reads, manager };
}

const AGENT_DIRS = [path.join('home', '.agents', 'skills'), path.join('home', '.claude', 'skills')];

/** True for an agent-folder link whose target is exactly the resolved skills directory + its name. */
function isOurAgentLink(rel: string, value: string | undefined, realSkills: string): boolean {
  return (
    AGENT_DIRS.includes(path.dirname(rel)) &&
    value === `-> ${path.join(realSkills, path.basename(rel))}`
  );
}

/** The plugin fs, recording every path whose content or listing is read. */
function recordingFs(fs: PluginFs, reads: string[]): PluginFs {
  return {
    ...fs,
    read: (p) => (reads.push(p), fs.read(p)),
    list: (p) => (reads.push(p), fs.list(p)),
  };
}

/** The real path of `p` (relative to `home`), resolving its longest existing prefix. */
async function resolveFrom(home: string, p: string): Promise<string> {
  let existing = path.resolve(home, p);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(await realpath(existing), ...rest);
    } catch {
      rest.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
  }
}

async function readsOutside(home: string, reads: string[]): Promise<string[]> {
  const skills = await realpath(path.join(home, '.agentskills'));
  const outside = await Promise.all(
    reads.map(async (p) => {
      // Listing may read a direct child's own SKILL.md through a link the user placed there.
      const [root, child, file, ...rest] = p.split('/');
      if (p === '.agents/skills' || p === '.claude/skills') return null;
      if (
        root === '.agentskills' &&
        isFolderName(child ?? '') &&
        file === 'SKILL.md' &&
        !rest.length
      ) {
        return null;
      }
      const real = await resolveFrom(home, p);
      return real !== skills && !real.startsWith(skills + path.sep) ? p : null;
    })
  );
  return outside.filter((p): p is string => p !== null);
}

/** Every entry under `root` (links not followed): relative path -> content or link target. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    const children = await Promise.all(
      (await readdir(dir, { withFileTypes: true })).map(async (entry) => {
        const full = path.join(dir, entry.name);
        const rel = path.relative(root, full);
        if (entry.isSymbolicLink()) return [rel, `-> ${await readlink(full)}`] as const;
        if (entry.isDirectory()) {
          await walk(full);
          return [rel, '<dir>'] as const;
        }
        return [rel, await readFile(full, 'utf-8')] as const;
      })
    );
    for (const [rel, value] of children) entries.set(rel, value);
  }
  await walk(root);
  return entries;
}

function equalSnapshots(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
}

/** Every entry but the skill's own folder and our links for it in the agent folders. */
function outsideSkill(
  entries: Map<string, string>,
  home: { skillsRel: string; realSkills: string },
  name: string
): Map<string, string> {
  const own = path.join(home.skillsRel, name);
  return new Map(
    [...entries].filter(
      ([rel, value]) =>
        rel !== own &&
        !rel.startsWith(own + path.sep) &&
        !(path.basename(rel) === name && isOurAgentLink(rel, value, home.realSkills))
    )
  );
}

/** One path segment naming a direct child: what any existing skill folder can be called. */
const isFolderName = (name: string) => isSkillFolderName(name);
const isWindowsFixtureName = (name: string) =>
  process.platform !== 'win32' ||
  (!/[<>:"/\\|?*\u0000-\u001f]/.test(name) &&
    !/[\uD800-\uDFFF]/.test(name) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(name));
/** Install and create never write into a linked folder. */
const writable = (name: string) => isValidSkillName(name) && name !== LINKED && name !== EMPTY_LINK;
const acceptedFor = {
  install: writable,
  installById: writable,
  // Create makes a new skill only: an existing one (SKILL.md present) is refused.
  create: (name: string) => writable(name) && !['existing', FILE_LINK, EMPTY_MD].includes(name),
  remove: isFolderName,
};

const operations = {
  install: (m: AgentSkillsManager, name: string) =>
    m.installSkill({ id: name, skillMdContent: '---\nname: x\n---\n' }),
  installById: (m: AgentSkillsManager, name: string) =>
    m.installSkill({ id: 'catalog:x', installId: name, skillMdContent: '---\nname: x\n---\n' }),
  create: (m: AgentSkillsManager, name: string) =>
    m.createSkill({ name, description: 'd', content: 'body' }),
  remove: (m: AgentSkillsManager, name: string) => m.removeSkill(name),
};

describe('skill operations by name', () => {
  it(
    'install, create and remove change only .agentskills/<name> and read nothing outside',
    async () => {
      // Per kind of skills root, one home for every run whose operation changed nothing; a
      // fresh one after any change.
      const homes = [await makeHome(false), await makeHome(true)];
      const baselines = [await snapshot(homes[0]!.root), await snapshot(homes[1]!.root)];
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(...(Object.keys(operations) as Array<keyof typeof operations>)),
          skillName,
          fc.boolean(),
          async (op, name, linkedRoot) => {
            const kind = linkedRoot ? 1 : 0;
            const home = homes[kind]!;
            const baseline = baselines[kind]!;
            home.reads.length = 0;
            const result = await operations[op](home.manager, name);
            const after = await snapshot(home.root);
            expect(await readsOutside(home.home, home.reads)).toEqual([]);
            if (!acceptedFor[op](name)) {
              expect(result.success).toBe(false);
              expect(after).toEqual(baseline);
            } else {
              expect(result.success).toBe(true);
              expect(outsideSkill(after, home, name)).toEqual(outsideSkill(baseline, home, name));
            }
            if (!equalSnapshots(after, baseline)) {
              await rm(home.root, { recursive: true, force: true });
              homes[kind] = await makeHome(linkedRoot);
              baselines[kind] = await snapshot(homes[kind]!.root);
            }
          }
        ),
        interrupt
      );
      for (const home of homes) await rm(home.root, { recursive: true, force: true });
    },
    timeout
  );

  it('install and create write nothing on a file system that cannot resolve links', async () => {
    const { root, home } = await makeHome();
    const { realpath: _realpath, ...withoutRealpath } = createLocalPluginFs(home);
    const deps = {
      agentHost: { fs: withoutRealpath, homeDir: home },
      logger: noopLogger,
    } as unknown as AgentConfigRuntimeDeps;
    const manager = new AgentSkillsManager(deps, createAgentConfigSkillsModel());
    const before = await snapshot(root);
    expect((await manager.installSkill({ id: 'fresh', skillMdContent: 'x' })).success).toBe(false);
    expect((await manager.installSkill({ id: LINKED, skillMdContent: 'x' })).success).toBe(false);
    expect((await manager.createSkill({ name: 'fresh', description: 'd' })).success).toBe(false);
    expect(await snapshot(root)).toEqual(before);
    await rm(root, { recursive: true, force: true });
  });

  it('the plugin fs never deletes its own root', async () => {
    const { root } = await makeHome();
    const fs = createLocalPluginFs(path.join(root, 'home'));
    const before = await snapshot(root);
    for (const target of ['', '.', './', 'x/..', '.agentskills/..']) {
      await fs.delete(target).catch(() => undefined);
    }
    expect(await snapshot(root)).toEqual(before);
  });

  it(
    'lists every skill folder with its label, and removes exactly the listed folders',
    async () => {
      // Folder names a user can create by hand: any one segment, such as `Bad.Name` or `has space`.
      const folderName = fc
        .string({ minLength: 1, maxLength: 10 })
        .filter(
          (n) =>
            isFolderName(n) &&
            isWindowsFixtureName(n) &&
            !['existing', LINKED, EMPTY_LINK, FILE_LINK, EMPTY_MD].includes(n.toLowerCase()) &&
            Buffer.byteLength(n) < 200
        );
      const shared = [await makeHome(false), await makeHome(true)];
      let runs = 0;
      await fc.assert(
        fc.asyncProperty(
          fc.uniqueArray(fc.record({ name: folderName, link: fc.boolean() }), {
            maxLength: 3,
            selector: (f) => f.name.toLowerCase(),
          }),
          fc.boolean(),
          async (folders, linkedRoot) => {
            // One home per kind of skills root for all runs: reset it to the fixture's skills.
            const { root, manager, skillsRel, realSkills } = shared[linkedRoot ? 1 : 0]!;
            const skills = path.join(root, skillsRel);
            const fixed = new Set(['.emdash', 'existing', LINKED, EMPTY_LINK, FILE_LINK, EMPTY_MD]);
            await Promise.all(
              (await readdir(skills))
                .filter((entry) => !fixed.has(entry))
                .map((entry) => rm(path.join(skills, entry), { recursive: true, force: true }))
            );
            await addFixedSkills(skills);
            const run = runs++;

            await Promise.all(
              folders.map(async ({ name, link }, i) => {
                const target = link
                  ? path.join(root, 'outside', `r${run}-t${i}`)
                  : path.join(skills, name);
                await mkdir(target, { recursive: true });
                await writeFile(
                  path.join(target, 'SKILL.md'),
                  `---\nname: s${i}\ndescription: d${i}\n---\n`
                );
                if (link) await symlink(target, path.join(skills, name));
              })
            );
            // Every folder but `.emdash` with a non-empty SKILL.md (links included) is listed,
            // labelled with its frontmatter name and description.
            const expectedList = [
              { installId: 'existing', displayName: 'existing', description: '' },
              { installId: LINKED, displayName: 'linked', description: '' },
              { installId: FILE_LINK, displayName: 'file skill', description: 'linked file' },
              ...folders.map((f, i) => ({
                installId: f.name,
                displayName: `s${i}`,
                description: `d${i}`,
              })),
            ].sort((a, b) => byCodeUnit(a.installId, b.installId));
            const listed = (await manager.refresh())
              .map(({ installId, displayName, description }) => ({
                installId: installId ?? '',
                displayName,
                description,
              }))
              .sort((a, b) => byCodeUnit(a.installId, b.installId));
            expect(listed).toEqual(expectedList);
            const names = expectedList.map((skill) => skill.installId);

            // Removing every listed skill removes exactly those folders (a link, not its target).
            const before = await snapshot(root);
            await Promise.all(
              names.map(async (name) => {
                expect((await manager.removeSkill(name)).success, name).toBe(true);
              })
            );
            // ...and our links for them in the agent folders; users' own entries stay.
            const removed = (rel: string, value: string) =>
              names.some((name) => {
                const own = path.join(skillsRel, name);
                if (rel === own || rel.startsWith(own + path.sep)) return true;
                return path.basename(rel) === name && isOurAgentLink(rel, value, realSkills);
              });
            const expected = new Map([...before].filter(([rel, value]) => !removed(rel, value)));
            expect(await snapshot(root)).toEqual(expected);
            for (const i of folders.keys()) {
              await rm(path.join(root, 'outside', `r${run}-t${i}`), {
                recursive: true,
                force: true,
              });
            }
          }
        ),
        interrupt
      );
      for (const home of shared) await rm(home.root, { recursive: true, force: true });
    },
    timeout
  );
});

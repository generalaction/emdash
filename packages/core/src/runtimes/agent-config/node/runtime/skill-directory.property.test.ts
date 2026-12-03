/**
 * Property tests: skill operations by name touch only that skill's own directory.
 *
 * Law, for every string used as a skill name and every operation that takes one (install,
 * create, remove) against a real temporary home under `os.tmpdir()` that holds other skills,
 * a skill directory that is a symlink to a directory outside the skills directory, and canary
 * files and directories beside and above the skills directory:
 * - the operation is rejected and changes nothing, unless the name is one plain path segment
 *   (`isValidSkillName`) whose real path is a direct child of the skills directory;
 * - when it is accepted, nothing outside `.agentskills/<name>/` changes.
 * And listing installed skills returns only such names, never one whose directory resolves
 * elsewhere.
 */
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { noopLogger } from '@emdash/shared/logger';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isValidSkillName } from '#primitives/skills/api';
import { createLocalPluginFs } from '#services/agent-plugins/api/plugins/helpers/local-plugin-fs';
import { createAgentConfigSkillsModel } from '../state/live-models';
import { AgentSkillsManager } from './skills';
import type { AgentConfigRuntimeDeps } from './types';

// Real I/O per run: the time limit grows with FC_NUM_RUNS (5 s at the default 100 runs).
const timeout = Math.max(5_000, Number(process.env.FC_NUM_RUNS ?? 100) * 60);

const LINKED = 'linked';
const validName = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}[a-z0-9]$/).filter(isValidSkillName);
const skillName = fc.oneof(
  validName,
  // The names most likely to escape: a symlinked skill and the parent directory.
  fc.constantFrom(LINKED, '..', ''),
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
 *   home/.agentskills/linked -> ../../outside/linkdir
 */
async function makeHome() {
  const root = path.join(base, `r${counter++}`);
  const home = path.join(root, 'home');
  const skills = path.join(home, '.agentskills');
  await mkdir(path.join(skills, 'existing'), { recursive: true });
  await mkdir(path.join(skills, '.emdash'), { recursive: true });
  await mkdir(path.join(home, '.agentskills.bak'), { recursive: true });
  await mkdir(path.join(root, 'outside', 'linkdir'), { recursive: true });
  await writeFile(path.join(root, 'above.txt'), 'above');
  await writeFile(path.join(root, 'outside', 'canary.txt'), 'outside');
  await writeFile(path.join(root, 'outside', 'linkdir', 'SKILL.md'), '---\nname: linked\n---\n');
  await writeFile(path.join(home, 'notes.txt'), 'notes');
  await writeFile(path.join(home, '.agentskills.bak', 'SKILL.md'), 'backup');
  await writeFile(path.join(skills, 'existing', 'SKILL.md'), '---\nname: existing\n---\n');
  await writeFile(path.join(skills, '.emdash', 'skillssh-installs.json'), '{}');
  await symlink(path.join('..', '..', 'outside', 'linkdir'), path.join(skills, LINKED));
  const deps = {
    agentHost: { fs: createLocalPluginFs(home), homeDir: home },
    logger: noopLogger,
  } as unknown as AgentConfigRuntimeDeps;
  return { root, manager: new AgentSkillsManager(deps, createAgentConfigSkillsModel()) };
}

/** Every entry under `root` (links not followed): relative path -> content or link target. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (entry.isSymbolicLink()) entries.set(rel, `-> ${await readlink(full)}`);
      else if (entry.isDirectory()) {
        entries.set(rel, '<dir>');
        await walk(full);
      } else entries.set(rel, await readFile(full, 'utf-8'));
    }
  }
  await walk(root);
  return entries;
}

function outsideSkill(entries: Map<string, string>, name: string): Map<string, string> {
  const own = path.join('home', '.agentskills', name);
  return new Map([...entries].filter(([rel]) => rel !== own && !rel.startsWith(own + path.sep)));
}

const accepted = (name: string) => isValidSkillName(name) && name !== LINKED;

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
  it.each(Object.keys(operations) as Array<keyof typeof operations>)(
    '%s touches only .agentskills/<name>/ of an accepted name',
    async (op) => {
      await fc.assert(
        fc.asyncProperty(skillName, async (name) => {
          const { root, manager } = await makeHome();
          const before = await snapshot(root);
          const result = await operations[op](manager, name);
          const after = await snapshot(root);
          if (!accepted(name)) {
            expect(result.success).toBe(false);
            expect(after).toEqual(before);
          } else {
            expect(outsideSkill(after, name)).toEqual(outsideSkill(before, name));
          }
          // One home per run: remove it now so the temporary tree stays small.
          await rm(root, { recursive: true, force: true });
        })
      );
    },
    timeout
  );

  it('the plugin fs never deletes its own root', async () => {
    const { root } = await makeHome();
    const fs = createLocalPluginFs(path.join(root, 'home'));
    const before = await snapshot(root);
    for (const target of ['', '.', './', 'x/..', '.agentskills/..']) {
      await fs.delete(target).catch(() => undefined);
    }
    expect(await snapshot(root)).toEqual(before);
  });

  it('lists only skills whose directory is inside the skills directory', async () => {
    const { manager } = await makeHome();
    const listed = await manager.refresh();
    expect(listed.map((skill) => skill.installId)).toEqual(['existing']);
  });
});

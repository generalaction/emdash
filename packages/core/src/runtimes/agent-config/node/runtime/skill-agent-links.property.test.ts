/**
 * Property test: installed skills are linked into the agents' own skill folders, and only our own
 * links there are ever changed.
 *
 * Locations: `~/.agents/skills` always, `~/.claude/skills` only when `~/.claude` exists. Model, per
 * name and location: `ours` (a link to that skill in the resolved skills directory), `foreign`
 * (anything else: a user's own skill folder or a link elsewhere) or `absent`. For every sequence of
 * install, create, remove and listing, against a real temporary home (plain or linked skills
 * directory; with or without `~/.claude`), after every step:
 * - a listed skill with a valid name has our link wherever the location was absent or ours (a stale
 *   link of ours to another entry of the skills directory is replaced);
 * - a foreign entry is never changed, and a removed skill leaves no link of ours;
 * - the listing reports each location as linked or skipped accordingly;
 * - nothing is created under `~/.claude` when it does not exist.
 */
import {
  lstat,
  mkdir,
  mkdtemp,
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
import { isValidSkillName } from '#primitives/skills/api';
import { createLocalPluginFs } from '#services/agent-plugins/api/plugins/helpers/local-plugin-fs';
import { createAgentConfigSkillsModel } from '../state/live-models';
import { AgentSkillsManager } from './skills';
import type { AgentConfigRuntimeDeps } from './types';

// Real I/O per run: the time limit follows the configured run count (agents/workflows/testing.md).
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = { interruptAfterTimeLimit: timeout * 0.8, markInterruptAsFailure: true };

type Entry = 'ours' | 'foreign' | 'absent';
const POOL = ['alpha', 'beta', 'existing', 'linked', 'taken', 'foreign', 'stale', 'user-own'];
const LOCATIONS = [
  { label: '~/.agents/skills', rel: path.join('.agents', 'skills'), claude: false },
  { label: '~/.claude/skills', rel: path.join('.claude', 'skills'), claude: true },
];

let base: string;
let counter = 0;
beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'skill-links-prop-'));
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

const skillMd = (name: string) => `---\nname: ${name}\ndescription: d\n---\n`;

/**
 * root/home/.agentskills (or a link to root/dotfiles/skills): existing, taken, foreign, stale and
 * `linked` (a link to root/outside/linkdir). Agent folders: a user's own `taken` folder in both,
 * `user-own` in Claude's, a foreign link `foreign` and our stale link `stale` in the shared one.
 */
async function makeHome(linkedRoot: boolean, withClaude: boolean) {
  const root = path.join(base, `r${counter++}`);
  const home = path.join(root, 'home');
  const skills = path.join(root, linkedRoot ? 'dotfiles/skills' : 'home/.agentskills');
  await mkdir(path.join(root, 'outside', 'linkdir'), { recursive: true });
  await writeFile(path.join(root, 'outside', 'linkdir', 'SKILL.md'), skillMd('linked'));
  for (const name of ['existing', 'taken', 'foreign', 'stale']) {
    await mkdir(path.join(skills, name), { recursive: true });
    await writeFile(path.join(skills, name, 'SKILL.md'), skillMd(name));
  }
  await symlink(path.join(root, 'outside', 'linkdir'), path.join(skills, 'linked'));
  await mkdir(home, { recursive: true });
  if (linkedRoot) await symlink(skills, path.join(home, '.agentskills'));
  const realSkills = await realpath(skills);
  const agents = path.join(home, '.agents', 'skills');
  await mkdir(path.join(agents, 'taken'), { recursive: true });
  await writeFile(path.join(agents, 'taken', 'SKILL.md'), 'user skill');
  await symlink(path.join(root, 'outside', 'linkdir'), path.join(agents, 'foreign'));
  await symlink(path.join(realSkills, 'gone'), path.join(agents, 'stale'));
  if (withClaude) {
    for (const name of ['taken', 'user-own']) {
      await mkdir(path.join(home, '.claude', 'skills', name), { recursive: true });
      await writeFile(path.join(home, '.claude', 'skills', name, 'SKILL.md'), 'user skill');
    }
  }
  const deps = {
    agentHost: { fs: createLocalPluginFs(home), homeDir: home },
    logger: noopLogger,
  } as unknown as AgentConfigRuntimeDeps;
  return {
    root,
    home,
    realSkills,
    manager: new AgentSkillsManager(deps, createAgentConfigSkillsModel()),
  };
}

async function entryOf(
  home: string,
  rel: string,
  name: string,
  realSkills: string
): Promise<Entry> {
  const full = path.join(home, rel, name);
  const stat = await lstat(full).catch(() => null);
  if (!stat) return 'absent';
  const ours = stat.isSymbolicLink() && (await readlink(full)) === path.join(realSkills, name);
  return ours ? 'ours' : 'foreign';
}

/** A link of ours to another entry of the skills directory counts as ours to be replaced. */
async function initialEntry(home: string, rel: string, name: string, realSkills: string) {
  const full = path.join(home, rel, name);
  const target = await readlink(full).catch(() => null);
  if (target !== null && path.dirname(target) === realSkills) return 'ours' as Entry;
  return entryOf(home, rel, name, realSkills);
}

describe('agent links', () => {
  it(
    'link, keep or remove exactly as the model says, for every operation sequence',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.tuple(
              fc.constantFrom('install', 'create', 'remove', 'list'),
              fc.constantFrom(...POOL)
            ),
            { maxLength: 6 }
          ),
          fc.boolean(),
          fc.boolean(),
          async (commands, linkedRoot, withClaude) => {
            const { root, home, realSkills, manager } = await makeHome(linkedRoot, withClaude);
            const locations = LOCATIONS.filter((l) => withClaude || !l.claude);
            const model = new Map<string, Entry>();
            for (const name of POOL) {
              for (const l of locations) {
                model.set(`${l.rel}/${name}`, await initialEntry(home, l.rel, name, realSkills));
              }
            }
            for (const [op, name] of [['list', ''] as const, ...commands]) {
              if (op === 'install')
                await manager.installSkill({ id: name, skillMdContent: skillMd(name) });
              if (op === 'create') await manager.createSkill({ name, description: 'd' });
              if (op === 'remove') await manager.removeSkill(name);
              const listed = await manager.refresh();
              const stored = new Set(listed.map((s) => s.installId ?? ''));
              for (const n of POOL) {
                for (const l of locations) {
                  const key = `${l.rel}/${n}`;
                  const expected: Entry =
                    model.get(key) === 'foreign' ? 'foreign' : stored.has(n) ? 'ours' : 'absent';
                  expect(await entryOf(home, l.rel, n, realSkills), `${op} ${name}: ${key}`).toBe(
                    expected
                  );
                  model.set(key, expected);
                }
              }
              for (const skill of listed) {
                const n = skill.installId ?? '';
                if (!isValidSkillName(n)) continue;
                for (const l of locations) {
                  const entry = model.get(`${l.rel}/${n}`);
                  expect(skill.agentLinks?.linked.includes(l.label), `${n} ${l.label}`).toBe(
                    entry === 'ours'
                  );
                  expect(skill.agentLinks?.skipped.includes(l.label), `${n} ${l.label}`).toBe(
                    entry === 'foreign'
                  );
                }
              }
            }
            if (!withClaude)
              expect(await lstat(path.join(home, '.claude')).catch(() => null)).toBeNull();
            await rm(root, { recursive: true, force: true });
          }
        ),
        interrupt
      );
    },
    timeout
  );

  it('listing again changes nothing once every link is in place', async () => {
    const { root, home, manager } = await makeHome(false, true);
    await manager.refresh();
    const before = await Promise.all(
      LOCATIONS.flatMap((l) =>
        POOL.map((n) =>
          lstat(path.join(home, l.rel, n)).then(
            (s) => s.mtimeMs,
            () => -1
          )
        )
      )
    );
    await manager.refresh();
    const after = await Promise.all(
      LOCATIONS.flatMap((l) =>
        POOL.map((n) =>
          lstat(path.join(home, l.rel, n)).then(
            (s) => s.mtimeMs,
            () => -1
          )
        )
      )
    );
    expect(after).toEqual(before);
    await rm(root, { recursive: true, force: true });
  });
});

/**
 * Model-based property test: installed skills are linked into the agents' own skill folders, and
 * only the app's own links there are ever changed.
 *
 * Locations: `~/.agents/skills` always, `~/.claude/skills` only when `~/.claude` exists. An entry
 * there is the app's own link only when it is a link whose target, as written, is exactly
 * `<resolved skills directory>/<same name>`. Anything else is foreign.
 *
 * The model holds the skills in the store and, per location and name, `ours`, a foreign entry
 * (with its exact content), or nothing. Commands, against a real temporary home (plain or linked
 * skills directory, with or without `~/.claude`):
 * - app: install, create, remove, list, two installs interleaved with a listing;
 * - user: place a foreign entry (own folder, link elsewhere, an alias link to another skill in the
 *   store, relative links, trailing-slash, `//` and `/./` spellings of our target), delete a store
 *   folder by hand, make an agent folder fail writes (EACCES, EPERM, EROFS, ENOSPC, ENOTDIR,
 *   ELOOP), or swap an entry for a real folder the moment the app next writes or removes it;
 * - Windows results, simulated in the plugin fs: a store the user may not list (its listing reads
 *   as empty, a strict listing fails with EPERM, `exists` is false and `readlink` null for its
 *   entries, deleting them fails, and `realpath` of the store itself still succeeds), and a
 *   location whose new links do not resolve (a junction to a network path).
 * An unreadable store lists nothing and changes no link; a link that does not resolve is reported
 * as failed, and one the app has just made is removed again.
 * After every command the agent folders equal the model, and every listing reports each location
 * as linked (ours), skipped (foreign) or failed (with the error code). Every operation succeeds.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import {
  lstat,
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
import type { CatalogSkill } from '#primitives/skills/api';
import { createLocalPluginFs } from '#services/agent-plugins/api/plugins/helpers/local-plugin-fs';
import { createAgentConfigSkillsModel } from '../state/live-models';
import { AgentSkillsManager } from './skills';
import type { AgentConfigRuntimeDeps } from './types';

// Real I/O per run: the time limit follows the configured run count (agents/workflows/testing.md).
const timeout = Math.max(15_000, 1_000 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = { interruptAfterTimeLimit: timeout * 0.8, markInterruptAsFailure: true };

const NAMES = ['alpha', 'beta', 'existing', 'taken', 'alias'] as const;
const LOCATIONS = [
  { label: '~/.agents/skills', rel: '.agents/skills' },
  { label: '~/.claude/skills', rel: '.claude/skills' },
] as const;
const CODES = ['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'ENOTDIR', 'ELOOP'] as const;
const FOREIGN_KINDS = [
  'dir',
  'elsewhere',
  'alias',
  'relative',
  'relative-cwd',
  'trailing',
  'double',
  'dot',
] as const;
const generatedForeignKinds =
  process.platform === 'win32'
    ? FOREIGN_KINDS.filter((kind) => !['trailing', 'double', 'dot'].includes(kind))
    : FOREIGN_KINDS;

type Slot = 'ours' | { dir: string } | { link: string };
type Model = {
  withClaude: boolean;
  store: Set<string>;
  agents: Map<string, Slot>; // `${location}/${name}`
  failing: Map<number, string>; // location -> error code of every write there
  armed: Set<number>; // locations whose next write or removal meets a swapped-in folder
  unreadable: boolean; // the store may not be listed or read
  broken: Set<number>; // locations whose links do not resolve
};
type Real = {
  home: string;
  root: string;
  storeDir: string;
  realStore: string;
  manager: AgentSkillsManager;
  failing: Map<number, string>;
  armed: Set<number>;
  swapped: string[];
  unreadable: boolean;
  broken: Set<number>;
};

const STORE = '.agentskills';
const NO_RESOLVE = 'link does not resolve';
const keyOf = (loc: number, name: string) => `${loc}/${name}`;
const locs = (m: Model) => (m.withClaude ? [0, 1] : [0]);
const skillMd = (name: string) => `---\nname: ${name}\ndescription: d\n---\n`;

/**
 * The plugin fs with the user's interference: writes into a failing location throw its code, and
 * in an armed location the entry the app next writes or removes is first replaced by a real folder.
 */
function interferingFs(fs: PluginFs, real: () => Real): PluginFs {
  const before = async (p: string) => {
    const r = real();
    const loc = LOCATIONS.findIndex((l) => p.startsWith(`${l.rel}/`));
    if (loc < 0) return;
    const name = p.slice(LOCATIONS[loc]!.rel.length + 1).split('/')[0] ?? '';
    const key = keyOf(loc, name);
    const code = r.failing.get(loc);
    if (code) throw Object.assign(new Error(code), { code });
    if (r.armed.delete(loc)) {
      r.swapped.push(key);
      // One synchronous step, as another process would do it: nothing of ours runs in between.
      rmSync(path.join(r.home, p), { force: true });
      mkdirSync(path.join(r.home, p), { recursive: true });
      writeFileSync(path.join(r.home, p, 'SKILL.md'), 'swapped');
    }
  };
  // What Windows gives for a store the user may not list (see the file comment).
  const denied = (p: string) => real().unreadable && (p === STORE || p.startsWith(`${STORE}/`));
  const eperm = () => Object.assign(new Error('EPERM'), { code: 'EPERM' });
  const unresolvable = (p: string) =>
    [...real().broken].some((loc) => p.startsWith(`${LOCATIONS[loc]!.rel}/`));
  return {
    ...fs,
    list: async (p) => (denied(p) ? [] : fs.list(p)),
    readdir: async (p) => {
      if (denied(p)) throw eperm();
      return fs.readdir!(p);
    },
    exists: async (p) => !denied(p) && fs.exists(p),
    readlink: async (p) => (denied(p) ? null : fs.readlink!(p)),
    realpath: async (p) => (unresolvable(p) || (p !== STORE && denied(p)) ? null : fs.realpath!(p)),
    symlink: async (t, p) => (await before(p), fs.symlink!(t, p)),
    removeLink: async (p) => (await before(p), fs.removeLink!(p)),
    delete: async (p) => {
      if (denied(p)) throw eperm();
      return (await before(p), fs.delete(p));
    },
  };
}

let base: string;
let counter = 0;
beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'skill-links-prop-'));
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

/** Store: `existing`, `taken`. Agent folders: the user's own `taken`, and `user-own` in Claude's. */
async function makeHome(linkedRoot: boolean, withClaude: boolean) {
  const root = path.join(base, `r${counter++}`);
  const home = path.join(root, 'home');
  const storeDir = path.join(root, linkedRoot ? 'dotfiles/skills' : 'home/.agentskills');
  await mkdir(path.join(root, 'outside'), { recursive: true });
  for (const name of ['existing', 'taken']) {
    await mkdir(path.join(storeDir, name), { recursive: true });
    await writeFile(path.join(storeDir, name, 'SKILL.md'), skillMd(name));
  }
  await mkdir(home, { recursive: true });
  if (linkedRoot) await symlink(storeDir, path.join(home, '.agentskills'));
  const model: Model = {
    withClaude,
    store: new Set(['existing', 'taken']),
    agents: new Map(),
    failing: new Map(),
    armed: new Set(),
    unreadable: false,
    broken: new Set(),
  };
  for (const loc of locs(model)) {
    await mkdir(path.join(home, LOCATIONS[loc]!.rel, 'taken'), { recursive: true });
    await writeFile(path.join(home, LOCATIONS[loc]!.rel, 'taken', 'SKILL.md'), 'user skill');
    model.agents.set(keyOf(loc, 'taken'), { dir: 'user skill' });
  }
  if (withClaude) {
    await mkdir(path.join(home, '.claude/skills/user-own'), { recursive: true });
    await writeFile(path.join(home, '.claude/skills/user-own/SKILL.md'), 'own');
    model.agents.set(keyOf(1, 'user-own'), { dir: 'own' });
  }
  const real: Real = {
    home,
    root,
    storeDir,
    realStore: await realpath(storeDir),
    manager: undefined as unknown as AgentSkillsManager,
    failing: new Map(),
    armed: new Set(),
    swapped: [],
    unreadable: false,
    broken: new Set(),
  };
  const deps = {
    agentHost: { fs: interferingFs(createLocalPluginFs(home), () => real), homeDir: home },
    logger: noopLogger,
  } as unknown as AgentConfigRuntimeDeps;
  real.manager = new AgentSkillsManager(deps, createAgentConfigSkillsModel());
  return { model, real };
}

/**
 * What a listing does: swapped entries are foreign, missing links appear where they resolve, and
 * orphans of ours go, but only after the store was listed: an unreadable store changes nothing.
 */
function settle(m: Model, r: Real) {
  for (const key of r.swapped.splice(0)) {
    m.armed.delete(Number(key.split('/')[0]));
    m.agents.set(key, { dir: 'swapped' });
  }
  if (m.unreadable) return;
  for (const loc of locs(m)) {
    for (const name of m.store) {
      if (!m.agents.has(keyOf(loc, name)) && !m.failing.has(loc) && !m.broken.has(loc)) {
        m.agents.set(keyOf(loc, name), 'ours');
      }
    }
  }
  for (const [key, slot] of m.agents) {
    const [loc, name] = key.split('/') as [string, string];
    if (slot === 'ours' && !m.store.has(name) && !m.failing.has(Number(loc))) m.agents.delete(key);
  }
}

/** The agent folders on disk equal the model; each listed skill reports its locations. */
async function check(m: Model, r: Real, listings: CatalogSkill[][]) {
  for (const loc of locs(m)) {
    const dir = path.join(r.home, LOCATIONS[loc]!.rel);
    const names = await readdir(dir).catch(() => [] as string[]);
    const expected = [...m.agents.keys()].filter((k) => k.startsWith(`${loc}/`));
    expect(names.map((n) => keyOf(loc, n)).sort()).toEqual(expected.sort());
    for (const name of names) {
      const full = path.join(dir, name);
      const stat = await lstat(full);
      const target = stat.isSymbolicLink() ? await readlink(full) : null;
      const actual: Slot | 'file' =
        target === path.join(r.realStore, name)
          ? 'ours'
          : target !== null
            ? { link: target }
            : stat.isDirectory()
              ? { dir: await readFile(path.join(full, 'SKILL.md'), 'utf-8') }
              : 'file';
      expect(actual, `${loc}/${name}`).toEqual(m.agents.get(keyOf(loc, name)));
    }
  }
  if (!m.withClaude) expect(await lstat(path.join(r.home, '.claude')).catch(() => null)).toBeNull();
  for (const listed of listings) {
    // An unreadable store lists as empty (no error is shown yet).
    if (m.unreadable) expect(listed).toEqual([]);
    for (const skill of listed) {
      const name = skill.installId ?? '';
      const expected = { linked: [] as string[], skipped: [] as string[], failed: [] as string[] };
      for (const loc of locs(m)) {
        const slot = m.agents.get(keyOf(loc, name));
        const { label } = LOCATIONS[loc]!;
        const failure = m.failing.has(loc) ? m.failing.get(loc) : NO_RESOLVE;
        // A link that does not resolve is reported as failed, ours or newly made (then removed).
        if (slot === 'ours' && !m.broken.has(loc)) expected.linked.push(label);
        else if (slot === 'ours') expected.failed.push(`${label} (${NO_RESOLVE})`);
        else if (slot) expected.skipped.push(label);
        else expected.failed.push(`${label} (${failure})`);
      }
      // Windows may append a best-effort junction removal error while reporting the unresolved
      // link. The link classification remains the invariant under test.
      const actual = skill.agentLinks
        ? {
            ...skill.agentLinks,
            failed: skill.agentLinks.failed.map((failure) =>
              failure.replace(/; removing it failed: [^)]+/, '')
            ),
          }
        : skill.agentLinks;
      expect(actual, name).toEqual(expected);
    }
  }
}

type Cmd = fc.AsyncCommand<Model, Real>;
function succeeded<T>(result: { success: boolean; data?: T }): T {
  expect(result.success).toBe(true);
  return result.data as T;
}

/** An app operation: run it, then the model takes a listing's effect, then compare. */
function appCommand(
  label: string,
  run: (m: Model, r: Real) => Promise<CatalogSkill[][]>,
  pre: (m: Model) => void = () => {},
  allowed: (m: Model) => boolean = () => true
): Cmd {
  return {
    check: allowed,
    async run(m, r) {
      pre(m);
      const listings = await run(m, r);
      if (listings.length) settle(m, r); // a refused create lists nothing
      await check(m, r, listings);
    },
    toString: () => label,
  };
}

const installOne = (r: Real, n: string) =>
  r.manager.installSkill({ id: n, skillMdContent: skillMd(n) }).then(succeeded<CatalogSkill[]>);
const install = (n: string) =>
  appCommand(
    `install ${n}`,
    async (_m, r) => [await installOne(r, n)],
    (m) => m.store.add(n),
    (m) => !m.unreadable
  );
const create = (n: string) =>
  appCommand(
    `create ${n}`,
    async (m, r) => {
      const result = await r.manager.createSkill({ name: n, description: 'd' });
      // Creating a skill that is already in the store is refused; anything else succeeds.
      expect(result.success, `create ${n}`).toBe(!m.store.has(n));
      m.store.add(n);
      return result.success ? [result.data] : [];
    },
    undefined,
    (m) => !m.unreadable
  );
const remove = (n: string) =>
  appCommand(`remove ${n}`, async (m, r) => {
    if (m.unreadable) {
      // Deleting in a store the user may not read fails; nothing changes.
      expect((await r.manager.removeSkill(n)).success).toBe(false);
      return [];
    }
    m.store.delete(n);
    // Our link stays, and is reported, where the location fails writes or is swapped meanwhile.
    const stuck = locs(m)
      .filter((loc) => m.agents.get(keyOf(loc, n)) === 'ours')
      .filter((loc) => m.failing.has(loc) || m.armed.has(loc));
    const { skills, notice } = succeeded<{ skills: CatalogSkill[]; notice?: string }>(
      await r.manager.removeSkill(n)
    );
    expect(notice === undefined, `notice: ${notice}`).toBe(stuck.length === 0);
    for (const loc of stuck) expect(notice).toContain(LOCATIONS[loc]!.label);
    return [skills];
  });
const list = appCommand('list', async (_m, r) => [await r.manager.refresh()]);
const interleave = (a: string, b: string) =>
  appCommand(
    `install ${a} || install ${b} || list`,
    async (_m, r) =>
      Promise.all([installOne(r, a), installOne(r, b), r.manager.refresh()]).then((l) =>
        a === b ? [l[2]] : l
      ),
    (m) => (m.store.add(a), m.store.add(b)),
    (m) => !m.unreadable
  );

/** A user's action: it changes the disk and the model the same way; the app does nothing. */
function userCommand(
  label: string,
  pre: (m: Model) => boolean,
  act: (m: Model, r: Real) => Promise<void>
): Cmd {
  return {
    check: pre,
    async run(m, r) {
      await act(m, r);
      await check(m, r, []);
    },
    toString: () => label,
  };
}

const placeForeign = (loc: number, n: string, kind: (typeof FOREIGN_KINDS)[number]) =>
  userCommand(
    `place ${kind} at ${loc}/${n}`,
    (m) => locs(m).includes(loc) && !m.agents.has(keyOf(loc, n)),
    async (m, r) => {
      const dir = path.join(r.home, LOCATIONS[loc]!.rel);
      const full = path.join(dir, n);
      const ours = path.join(r.realStore, n);
      await mkdir(dir, { recursive: true });
      if (kind === 'dir') {
        await mkdir(full);
        await writeFile(path.join(full, 'SKILL.md'), 'user skill');
        m.agents.set(keyOf(loc, n), { dir: 'user skill' });
        return;
      }
      const target = {
        elsewhere: path.join(r.root, 'outside'),
        alias: path.join(r.realStore, n === 'existing' ? 'alpha' : 'existing'),
        relative: path.relative(dir, ours),
        'relative-cwd': path.relative(process.cwd(), ours),
        trailing: `${ours}/`,
        double: `${r.realStore}//${n}`,
        dot: `${r.realStore}/./${n}`,
      }[kind];
      await symlink(target, full);
      const stored = (await readlink(full)) ?? target;
      const resolves = (await realpath(full).catch(() => null)) === ours;
      m.agents.set(keyOf(loc, n), stored === ours && resolves ? 'ours' : { link: stored });
    }
  );
const deleteByHand = (n: string) =>
  userCommand(
    `delete store ${n} by hand`,
    (m) => m.store.has(n),
    async (m, r) => {
      await rm(path.join(r.storeDir, n), { recursive: true, force: true });
      m.store.delete(n);
    }
  );
const setFailing = (loc: number, code: string | null) =>
  userCommand(
    `location ${loc} ${code ?? 'writable'}`,
    (m) => locs(m).includes(loc),
    async (m, r) => {
      for (const map of [m.failing, r.failing]) {
        if (code) map.set(loc, code);
        else map.delete(loc);
      }
    }
  );
const setUnreadable = (on: boolean) =>
  userCommand(
    `store ${on ? 'unreadable' : 'readable'}`,
    () => true,
    async (m, r) => {
      m.unreadable = r.unreadable = on;
    }
  );
const setBroken = (loc: number, on: boolean) =>
  userCommand(
    `links in ${loc} ${on ? 'do not resolve' : 'resolve'}`,
    (m) => locs(m).includes(loc),
    async (m, r) => {
      for (const set of [m.broken, r.broken]) {
        if (on) set.add(loc);
        else set.delete(loc);
      }
    }
  );
const armSwap = (loc: number) =>
  userCommand(
    `swap in a folder at the next write in ${loc}`,
    (m) => locs(m).includes(loc),
    async (m, r) => {
      m.armed.add(loc);
      r.armed.add(loc);
    }
  );

const nameArb = fc.constantFrom(...NAMES);
const locArb = fc.constantFrom(0, 1);
const commands = fc.commands(
  [
    nameArb.map(install),
    nameArb.map(create),
    nameArb.map(remove),
    fc.constant(list),
    fc.tuple(nameArb, nameArb).map(([a, b]) => interleave(a, b)),
    fc
      .tuple(locArb, nameArb, fc.constantFrom(...generatedForeignKinds))
      .map(([l, n, k]) => placeForeign(l, n, k)),
    nameArb.map(deleteByHand),
    fc.tuple(locArb, fc.option(fc.constantFrom(...CODES))).map(([l, c]) => setFailing(l, c)),
    locArb.map(armSwap),
    fc.boolean().map(setUnreadable),
    fc.tuple(locArb, fc.boolean()).map(([l, on]) => setBroken(l, on)),
  ],
  { maxCommands: 10, size: '+1' }
);

describe('agent links', () => {
  it(
    'agent folders always equal the model; foreign entries are never changed',
    async () => {
      await fc.assert(
        fc.asyncProperty(commands, fc.boolean(), fc.boolean(), async (cmds, linked, claude) => {
          const { model, real } = await makeHome(linked, claude);
          try {
            // Start from a listed home, so our links exist for the user to interfere with.
            await fc.asyncModelRun(() => ({ model, real }), [list, ...cmds]);
          } finally {
            await rm(real.root, { recursive: true, force: true });
          }
        }),
        interrupt
      );
    },
    timeout
  );

  it('keeps our link when the store cannot be listed again just before removing it', async () => {
    const { real } = await makeHome(false, false);
    try {
      await mkdir(path.join(real.home, '.agents/skills'), { recursive: true });
      await symlink(path.join(real.realStore, 'gone'), path.join(real.home, '.agents/skills/gone'));
      const fs = createLocalPluginFs(real.home);
      let listings = 0;
      const deps = {
        agentHost: {
          fs: {
            ...fs,
            // The first listing succeeds; the store is unreadable from then on.
            readdir: async (p: string) => {
              if (p === STORE && listings++ > 0)
                throw Object.assign(new Error(), { code: 'EPERM' });
              return fs.readdir!(p);
            },
          },
          homeDir: real.home,
        },
        logger: noopLogger,
      } as unknown as AgentConfigRuntimeDeps;
      await new AgentSkillsManager(deps, createAgentConfigSkillsModel()).refresh();
      expect(await readlink(path.join(real.home, '.agents/skills/gone'))).toBe(
        path.join(real.realStore, 'gone')
      );
    } finally {
      await rm(real.root, { recursive: true, force: true });
    }
  });

  // Windows: a junction cannot point to a network path, so none is made there.
  for (const root of [
    '\\\\localhost\\skillshare\\skillstore',
    '//localhost/skillshare/skillstore',
    '\\\\?\\UNC\\localhost\\skillshare\\skillstore',
    '\\\\.\\UNC\\localhost\\skillshare\\skillstore',
    '\\??\\UNC\\localhost\\skillshare\\skillstore',
  ]) {
    it(`makes no link to a skills folder on a network path (${root})`, async () => {
      const { real } = await makeHome(false, true);
      try {
        const fs = createLocalPluginFs(real.home);
        const linked: string[] = [];
        const deps = {
          agentHost: {
            fs: {
              ...fs,
              realpath: async (p: string) =>
                p === STORE
                  ? root
                  : p.startsWith(`${STORE}/`)
                    ? `${root}/${p.slice(STORE.length + 1)}`
                    : fs.realpath!(p),
              symlink: async (t: string, p: string) => (linked.push(p), fs.symlink!(t, p)),
            },
            homeDir: real.home,
          },
          logger: noopLogger,
        } as unknown as AgentConfigRuntimeDeps;
        const manager = new AgentSkillsManager(deps, createAgentConfigSkillsModel());
        const result = await manager.installSkill({
          id: 'alpha',
          skillMdContent: skillMd('alpha'),
        });
        expect(result.success).toBe(true);
        expect(linked).toEqual([]);
        const alpha = result.success ? result.data.find((s) => s.installId === 'alpha') : undefined;
        expect(alpha?.agentLinks?.failed).toEqual([
          '~/.agents/skills (the skills folder is on a network path)',
          '~/.claude/skills (the skills folder is on a network path)',
        ]);
      } finally {
        await rm(real.root, { recursive: true, force: true });
      }
    });
  }

  it('links a skills folder on a local path written in a long or device form', async () => {
    const { real } = await makeHome(false, false);
    try {
      const fs = createLocalPluginFs(real.home);
      const local = '\\\\?\\C:\\Users\\tester\\.agentskills';
      const deps = {
        agentHost: {
          fs: {
            ...fs,
            realpath: async (p: string) =>
              p === STORE
                ? local
                : p.startsWith(`${STORE}/`)
                  ? `${local}/${p.slice(STORE.length + 1)}`
                  : p.startsWith('.agents/skills/')
                    ? `${local}/${p.slice(15)}`
                    : fs.realpath!(p),
          },
          homeDir: real.home,
        },
        logger: noopLogger,
      } as unknown as AgentConfigRuntimeDeps;
      const manager = new AgentSkillsManager(deps, createAgentConfigSkillsModel());
      const result = await manager.installSkill({ id: 'alpha', skillMdContent: skillMd('alpha') });
      const alpha = result.success ? result.data.find((s) => s.installId === 'alpha') : undefined;
      expect(alpha?.agentLinks?.linked).toEqual(['~/.agents/skills']);
    } finally {
      await rm(real.root, { recursive: true, force: true });
    }
  });

  it('reports a new link that does not resolve and cannot be removed, and leaves it', async () => {
    const { real } = await makeHome(false, false);
    try {
      const fs = createLocalPluginFs(real.home);
      const deps = {
        agentHost: {
          fs: {
            ...fs,
            realpath: async (p: string) => (p.startsWith('.agents/') ? null : fs.realpath!(p)),
            removeLink: async () => {
              throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
            },
          },
          homeDir: real.home,
        },
        logger: noopLogger,
      } as unknown as AgentConfigRuntimeDeps;
      const manager = new AgentSkillsManager(deps, createAgentConfigSkillsModel());
      const result = await manager.installSkill({ id: 'alpha', skillMdContent: skillMd('alpha') });
      const alpha = result.success ? result.data.find((s) => s.installId === 'alpha') : undefined;
      expect(alpha?.agentLinks?.failed).toEqual([
        '~/.agents/skills (link does not resolve; removing it failed: EPERM)',
      ]);
      expect(await readlink(path.join(real.home, '.agents/skills/alpha'))).toBe(
        path.join(real.realStore, 'alpha')
      );
    } finally {
      await rm(real.root, { recursive: true, force: true });
    }
  });

  it('checks for ~/.claude once per listing', async () => {
    const { real } = await makeHome(false, true);
    try {
      for (const n of ['alpha', 'beta']) await installOne(real, n);
      const fs = createLocalPluginFs(real.home);
      const probed: string[] = [];
      const deps = {
        agentHost: { fs: { ...fs, exists: (p: string) => (probed.push(p), fs.exists(p)) } },
        logger: noopLogger,
      } as unknown as AgentConfigRuntimeDeps;
      await new AgentSkillsManager(deps, createAgentConfigSkillsModel()).refresh();
      expect(probed.filter((p) => p === '.claude')).toEqual(['.claude']);
    } finally {
      await rm(real.root, { recursive: true, force: true });
    }
  });
});

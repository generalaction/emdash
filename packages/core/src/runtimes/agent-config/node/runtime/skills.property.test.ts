/**
 * Property tests for skill install and removal names.
 *
 * Law: for every skill name n (valid, path-like, traversal, arbitrary text) and every home
 * directory holding other skills and unrelated files,
 * - `installSkill({ id: n })` fails and changes nothing when `isValidSkillName(n)` is false, and
 *   otherwise changes nothing outside `.agentskills/<n>/` except writing the link
 *   `.agents/skills/<n>` whose target is exactly the resolved `.agentskills/<n>`;
 * - `removeSkill(n)` for a valid n removes exactly `.agentskills/<n>/` and that link.
 * - Windows device names (`con`, `prn`, `aux`, `nul`, `com1`-`com9`, `lpt1`-`lpt9`), in any case,
 *   with or without an extension and with trailing dots or spaces, are not valid skill names on
 *   any platform: install and create refuse them with "Invalid skill name" and change nothing.
 * Runs against the real `createLocalPluginFs` in a temporary home under `os.tmpdir()`.
 *
 * Guards:
 * - ea556067f9 fix: validate skillId in install/uninstall to prevent path traversal (#1527),
 *   install half only (removal is not guarded here).
 */
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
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

// The time limit follows agents/workflows/testing.md.
const timeoutMs = Math.max(
  15_000,
  (process.platform === 'win32' ? 250 : 30) * (fc.readConfigureGlobal().numRuns ?? 100)
);

const validName = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}[a-z0-9]$/).filter(isValidSkillName);
const DEVICES = [
  'con',
  'prn',
  'aux',
  'nul',
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((d) => [`com${d}`, `lpt${d}`]),
];
const deviceName = fc
  .tuple(
    fc.constantFrom(...DEVICES),
    fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
    fc.constantFrom('', '.txt', '.md', '.tar.gz'),
    fc.constantFrom('', '.', ' ', '..', ' .')
  )
  .map(
    ([device, upper, extension, trailing]) =>
      device.replace(/./g, (c, i: number) => (upper[i] ? c.toUpperCase() : c)) +
      extension +
      trailing
  );
const skillNameInput = fc.oneof(
  deviceName,
  validName,
  fc.constantFrom('', '.', '..', '../x', '../..', 'a/b', '/etc', 'a\\b', '.emdash', 'A', '-a'),
  fc.tuple(fc.constantFrom('..', '.', 'x'), validName).map(([a, b]) => `${a}/${b}`),
  fc.string({ maxLength: 8 })
);

let base: string;
beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'skills-prop-'));
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

let counter = 0;
/** A fresh home with two installed skills, skill provenance and an unrelated user file. */
async function makeHome(others: string[]) {
  const home = path.join(base, `h${counter++}`, 'home');
  await mkdir(path.join(home, '.agentskills', '.emdash'), { recursive: true });
  for (const name of others) {
    await mkdir(path.join(home, '.agentskills', name), { recursive: true });
    await writeFile(path.join(home, '.agentskills', name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
  }
  await writeFile(path.join(home, '.agentskills', '.emdash', 'skillssh-installs.json'), '{}');
  await writeFile(path.join(home, 'notes.txt'), 'user data');
  await writeFile(path.join(path.dirname(home), 'outside.txt'), 'outside home');
  const fs = createLocalPluginFs(home);
  const deps = {
    agentHost: { fs, homeDir: home },
    logger: noopLogger,
  } as unknown as AgentConfigRuntimeDeps;
  const manager = new AgentSkillsManager(deps, createAgentConfigSkillsModel());
  // Listing links the existing skills into `.agents/skills`; the laws start from that state.
  await manager.refresh();
  return { home, manager };
}

/** Every file under the home's parent, relative path -> content (a link -> its target). */
async function snapshot(home: string): Promise<Map<string, string>> {
  const root = path.dirname(home);
  const files = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink())
        files.set(path.relative(root, full), `-> ${await readlink(full)}`);
      else if (entry.isDirectory()) await walk(full);
      else files.set(path.relative(root, full), await readFile(full, 'utf-8'));
    }
  }
  await walk(root);
  return files;
}

function outside(files: Map<string, string>, name: string): Map<string, string> {
  const prefix = path.join('home', '.agentskills', name) + path.sep;
  return new Map([...files].filter(([file]) => !file.startsWith(prefix)));
}

const linkKey = (name: string) => path.join('home', '.agents', 'skills', name);
/** What the app writes at `.agents/skills/<name>`: the resolved store path, exactly. */
const ourLink = async (home: string, name: string) =>
  `-> ${path.join(await realpath(path.join(home, '.agentskills')), name)}`;

describe('AgentSkillsManager names', () => {
  it(
    'install and create refuse Windows device names and change nothing',
    async () => {
      await fc.assert(
        fc.asyncProperty(deviceName, fc.boolean(), async (name, create) => {
          expect(isValidSkillName(name), name).toBe(false);
          const { home, manager } = await makeHome([]);
          try {
            const before = await snapshot(home);
            const result = create
              ? await manager.createSkill({ name, description: 'd' })
              : await manager.installSkill({ id: name, skillMdContent: '---\nname: x\n---\n' });
            expect(result.success).toBe(false);
            if (!result.success) {
              expect(result.error.message).toContain('Invalid skill name');
              expect(result.error.message).toContain('reserved by Windows');
            }
            expect(await snapshot(home)).toEqual(before);
          } finally {
            await rm(path.dirname(home), { recursive: true, force: true });
          }
        }),
        { interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );

  it(
    'installSkill rejects invalid names and never writes outside .agentskills/<name>/',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          skillNameInput,
          fc.uniqueArray(validName, { maxLength: 2 }),
          async (name, others) => {
            const { home, manager } = await makeHome(others);
            try {
              const before = await snapshot(home);
              const content = '---\nname: x\n---\n';
              const result = await manager.installSkill({ id: name, skillMdContent: content });
              const after = await snapshot(home);
              if (!isValidSkillName(name)) {
                expect(result.success).toBe(false);
                expect(after).toEqual(before);
              } else {
                expect(result.success).toBe(true);
                expect(after.get(path.join('home', '.agentskills', name, 'SKILL.md'))).toBe(
                  content
                );
                const expected = outside(before, name);
                expected.set(linkKey(name), await ourLink(home, name));
                expect(outside(after, name)).toEqual(expected);
              }
            } finally {
              await rm(path.dirname(home), { recursive: true, force: true });
            }
          }
        ),
        { interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );

  it(
    'removeSkill of a valid name removes exactly that skill',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          validName,
          fc.uniqueArray(validName, { maxLength: 2 }),
          fc.boolean(),
          async (name, others, installed) => {
            const { home, manager } = await makeHome(
              installed ? [...new Set([...others, name])] : others
            );
            try {
              const before = await snapshot(home);
              if (installed) expect(before.get(linkKey(name))).toBe(await ourLink(home, name));
              await manager.removeSkill(name);
              const after = await snapshot(home);
              const expected = outside(before, name);
              expected.delete(linkKey(name));
              expect(after).toEqual(expected);
            } finally {
              await rm(path.dirname(home), { recursive: true, force: true });
            }
          }
        ),
        { interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );
});

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emdashExecutableConfig, type EmdashConfig } from '#primitives/emdash-config/api';
import type { PersonalProjectConfig } from '../api';
import { readWorkspaceConfig } from './config-model';
import { resolveProjectConfig, teamConfigDigest } from './project-config';

/*
 * Laws:
 * - Reading: for every `.emdash.json` text — valid, truncated, corrupt, wrongly typed,
 *   with every field undefined, or no file at all — reading a workspace's config never
 *   throws, never writes or creates a file, and yields the schema-parsed config (or the
 *   empty default with `parseError` exactly when a present file does not parse).
 * - Precedence: the layers are ordered personal > team file > host default > built-in.
 *   For each generated choice of which layers define each field, the resolved field
 *   carries the value and the name of the highest layer that defines it (absent when no
 *   layer does), and adding or removing a definition in a layer below that one never
 *   changes the field. This assumes an approved team file.
 * - Approval: without one, no field resolves to a team command, and every field resolves as if
 *   the team file had no commands at all.
 * Run count and seed come from tooling/vitest/setup-fast-check.mjs.
 *
 * Guards:
 * - 16ae1a8c6e: a corrupted `.emdash.json` threw out of the settings read instead of
 *   falling back to defaults.
 * - 3ab9a66fc3: reading settings for a project without `.emdash.json` wrote a default
 *   file into the repository (get() must be read-only).
 */

const SCRIPT_KEYS = ['prepare', 'setup', 'run', 'teardown'] as const;

const text = fc.oneof(
  fc.constantFrom('', ' ', 'pnpm i', 'echo "x"', '.emdash.json', 'a\nb', 'ü✓'),
  fc.string({ maxLength: 8 })
);
const maybeUndefined = <T>(arb: fc.Arbitrary<T>) =>
  fc.oneof(fc.constant(undefined), fc.constant(undefined), arb);

const scriptsArb = fc.record({
  prepare: maybeUndefined(text),
  setup: maybeUndefined(text),
  run: maybeUndefined(text),
  teardown: maybeUndefined(text),
});

/** A config value the schema accepts (fields may be explicitly undefined). */
const validConfig = fc.record({
  preservePatterns: maybeUndefined(fc.array(text, { maxLength: 4 })),
  shellSetup: maybeUndefined(text),
  scripts: maybeUndefined(scriptsArb),
  excludePatterns: maybeUndefined(fc.array(text, { maxLength: 2 })),
});

const wrongValue = fc.oneof(
  fc.constant(null),
  fc.integer(),
  fc.boolean(),
  fc.constant([1]),
  fc.constant({})
);

type FileState = { kind: 'missing' } | { kind: 'present'; content: string };

const fileState: fc.Arbitrary<FileState> = fc.oneof(
  fc.constant<FileState>({ kind: 'missing' }),
  validConfig.map((config): FileState => ({
    kind: 'present',
    content: JSON.stringify(config, null, 2),
  })),
  // Truncated: a prefix of a valid file, e.g. an interrupted write.
  fc.tuple(validConfig, fc.nat()).map(([config, cut]): FileState => {
    const full = JSON.stringify(config, null, 2);
    return { kind: 'present', content: full.slice(0, cut % (full.length + 1)) };
  }),
  // Wrongly typed fields.
  fc
    .tuple(fc.constantFrom('preservePatterns', 'shellSetup', 'scripts', 'scripts.run'), wrongValue)
    .map(([field, value]): FileState => {
      const doc: Record<string, unknown> = {};
      if (field === 'scripts.run') doc.scripts = { run: value };
      else doc[field] = value;
      return { kind: 'present', content: JSON.stringify(doc) };
    }),
  fc
    .constantFrom('null', '[]', '"x"', '1', '{', '}', '{"scripts":', '﻿{}', '{nope}')
    .map((content): FileState => ({ kind: 'present', content })),
  fc.string({ maxLength: 12 }).map((content): FileState => ({ kind: 'present', content }))
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reference parse of `.emdash.json`, written independently of the zod schema. */
function referenceParse(content: string): { config: EmdashConfig; parseError: boolean } {
  let doc: unknown;
  try {
    // A leading byte order mark is not part of the JSON.
    doc = JSON.parse(content.replace(/^\uFEFF/, ''));
  } catch {
    return { config: {}, parseError: true };
  }
  if (!isPlainRecord(doc)) return { config: {}, parseError: true };
  const config: EmdashConfig = {};
  const { preservePatterns, shellSetup, scripts } = doc;
  if (preservePatterns !== undefined) {
    if (!Array.isArray(preservePatterns) || preservePatterns.some((p) => typeof p !== 'string')) {
      return { config: {}, parseError: true };
    }
    config.preservePatterns = (preservePatterns as string[]).filter((p) => p !== '.emdash.json');
  }
  if (shellSetup !== undefined) {
    if (typeof shellSetup !== 'string') return { config: {}, parseError: true };
    config.shellSetup = shellSetup;
  }
  if (scripts !== undefined) {
    if (!isPlainRecord(scripts)) return { config: {}, parseError: true };
    const parsed: NonNullable<EmdashConfig['scripts']> = {};
    for (const key of SCRIPT_KEYS) {
      const value = scripts[key];
      if (value === undefined) continue;
      if (typeof value !== 'string') return { config: {}, parseError: true };
      parsed[key] = value;
    }
    config.scripts = parsed;
  }
  return { config, parseError: false };
}

async function snapshotDir(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(dir)).sort()) {
    out[name] = await readFile(path.join(dir, name), 'utf8');
  }
  return out;
}

describe('workspace .emdash.json read (property)', () => {
  let root: string;
  let counter = 0;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'emdash-config-prop-'));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('never throws or writes, and yields the parsed config', async () => {
    await fc.assert(
      fc.asyncProperty(fileState, async (state) => {
        const dir = path.join(root, String(counter++));
        await mkdir(dir);
        await writeFile(path.join(dir, 'README.md'), 'readme');
        if (state.kind === 'present') {
          await writeFile(path.join(dir, '.emdash.json'), state.content);
        }
        const before = await snapshotDir(dir);

        const entry = await readWorkspaceConfig(dir);

        expect(await snapshotDir(dir)).toEqual(before);
        const expected =
          state.kind === 'missing'
            ? { config: {}, parseError: false }
            : referenceParse(state.content);
        expect(entry).toEqual(expected);
      })
    );
  });
});

type Layer = 'personal' | 'team' | 'host-default' | 'built-in';

/** Highest first. */
const PRECEDENCE: readonly Layer[] = ['personal', 'team', 'host-default', 'built-in'];

type Inputs = {
  personal: PersonalProjectConfig;
  team: EmdashConfig;
  host: { shellSetup?: string };
};

/**
 * Each resolved field, the layers that can define it, how a layer's definition is written
 * into the inputs, and the fixed value of the built-in layer when the field has one.
 */
type FieldSpec = {
  name: string;
  layers: Partial<Record<Exclude<Layer, 'built-in'>, (inputs: Inputs, value: unknown) => void>>;
  builtIn?: unknown;
  value: (layer: Layer) => fc.Arbitrary<unknown>;
};

const tagged = (layer: Layer) => text.map((t) => `${layer}:${t}`);
const taggedList = (layer: Layer) => fc.array(tagged(layer), { maxLength: 3 });

const FIELDS: FieldSpec[] = [
  {
    name: 'preservePatterns',
    layers: {
      personal: (i, v) => (i.personal.preservePatterns = v as string[]),
      team: (i, v) => (i.team.preservePatterns = v as string[]),
    },
    builtIn: [],
    value: taggedList,
  },
  {
    name: 'env',
    layers: { personal: (i, v) => (i.personal.env = v as Record<string, string>) },
    builtIn: {},
    value: (layer) => fc.dictionary(fc.constantFrom('A', 'B_C'), tagged(layer), { maxKeys: 2 }),
  },
  ...SCRIPT_KEYS.map((key): FieldSpec => ({
    name: key,
    layers: {
      personal: (i, v) => (i.personal.scripts = { ...i.personal.scripts, [key]: v as string }),
      team: (i, v) => (i.team.scripts = { ...i.team.scripts, [key]: v as string }),
    },
    value: tagged,
  })),
  {
    name: 'shellSetup',
    layers: {
      team: (i, v) => (i.team.shellSetup = v as string),
      'host-default': (i, v) => (i.host.shellSetup = v as string),
    },
    value: tagged,
  },
  {
    name: 'autoRunSetup',
    layers: { personal: (i, v) => (i.personal.autoRunSetup = v as boolean) },
    builtIn: true,
    value: () => fc.boolean(),
  },
  {
    name: 'autoRunRun',
    layers: { personal: (i, v) => (i.personal.autoRunRun = v as boolean) },
    builtIn: false,
    value: () => fc.boolean(),
  },
];

/** Per field: the value each definable layer holds, or undefined when it does not define it. */
type Definitions = Record<string, Partial<Record<Layer, unknown>>>;

const definitions: fc.Arbitrary<Definitions> = fc.record(
  Object.fromEntries(
    FIELDS.map((field) => [
      field.name,
      fc.record(
        Object.fromEntries(
          Object.keys(field.layers).map((layer) => [
            layer,
            maybeUndefined(field.value(layer as Layer)),
          ])
        ),
        { requiredKeys: [] }
      ),
    ])
  )
) as fc.Arbitrary<Definitions>;

function buildInputs(defs: Definitions): Inputs {
  const inputs: Inputs = { personal: {}, team: {}, host: {} };
  for (const field of FIELDS) {
    for (const [layer, write] of Object.entries(field.layers)) {
      const value = defs[field.name]?.[layer as Layer];
      if (value !== undefined) write(inputs, value);
    }
  }
  return inputs;
}

function resolve(defs: Definitions): Record<string, unknown> {
  const { personal, team, host } = buildInputs(defs);
  return resolveProjectConfig({
    personalConfig: {
      ...personal,
      approvedTeamConfigDigest: teamConfigDigest(emdashExecutableConfig(team)) ?? undefined,
    },
    workspaceConfig: team,
    hostSettings: host,
  }).resolved as Record<string, unknown>;
}

/** The highest layer defining `field` in `defs`, with its value; undefined when none does. */
function winner(field: FieldSpec, defs: Definitions): { value: unknown; from: Layer } | undefined {
  for (const layer of PRECEDENCE) {
    if (layer === 'built-in') {
      return field.builtIn === undefined ? undefined : { value: field.builtIn, from: layer };
    }
    const value = defs[field.name]?.[layer];
    if (value !== undefined) return { value, from: layer };
  }
  return undefined;
}

describe('project config approval (property)', () => {
  it('an unapproved team file resolves as if it had no commands', () => {
    fc.assert(
      fc.property(
        definitions,
        fc.oneof(fc.constant(undefined), fc.string()),
        (defs, approvedTeamConfigDigest) => {
          const { personal, team, host } = buildInputs(defs);
          const resolveWith = (workspaceConfig: EmdashConfig) =>
            resolveProjectConfig({
              personalConfig: { ...personal, approvedTeamConfigDigest },
              workspaceConfig,
              hostSettings: host,
            });
          const actual = resolveWith(team);
          expect(actual.resolved).toEqual(
            resolveWith({ preservePatterns: team.preservePatterns }).resolved
          );
          expect(actual.teamConfig.commands).toEqual(emdashExecutableConfig(team));
        }
      )
    );
  });
});

describe('project config precedence (property)', () => {
  it('each field comes from the highest layer that defines it', () => {
    fc.assert(
      fc.property(definitions, (defs) => {
        const resolved = resolve(defs);
        for (const field of FIELDS) {
          expect(resolved[field.name], field.name).toEqual(winner(field, defs));
        }
      })
    );
  });

  it('adding or removing a lower-layer definition never changes a field', () => {
    fc.assert(
      fc.property(definitions, definitions, (defs, other) => {
        const resolved = resolve(defs);
        for (const field of FIELDS) {
          const top = winner(field, defs);
          if (!top) continue;
          // Replace every layer below the winner with the other draw (which may add,
          // change or remove definitions there); the winner's layer and above stay.
          const rank = PRECEDENCE.indexOf(top.from);
          const changed: Definitions = { ...defs, [field.name]: { ...defs[field.name] } };
          for (const layer of PRECEDENCE.slice(rank + 1)) {
            changed[field.name][layer] = other[field.name]?.[layer];
          }
          expect(resolve(changed)[field.name], field.name).toEqual(resolved[field.name]);
        }
      })
    );
  });
});

/**
 * Property: the worktree root a new task worktree is placed under always reflects the
 * settings as they are at that moment — never a value read when the project was opened.
 *
 * Model-based (`fc.commands`) over the real `WorkspacePlacementResolver`. Commands change
 * a project's stored worktree-root override, change the host default worktree root, and
 * resolve the root (or the derived project pool) for one of two projects on one host.
 * After every resolve, the result equals the reference chain applied to the *current*
 * settings: first usable of (that project's override, host default), else the built-in
 * root; `~` expands against the host home, surrounding whitespace is ignored, relative
 * values are unusable. The pool is the root plus one segment that names the project's
 * repository, stays the same for that project whatever the root, and differs between the
 * two projects.
 *
 * Guards no past fix by revert: #2219 (625c41df91 / be603e8ee6, a worktree pool path
 * computed once at project-provider creation) changed code that no longer exists, so its
 * revert cannot be replayed against this resolver.
 */
import { createPathProfile } from '@emdash/core/primitives/path/api';
import { ok } from '@emdash/shared';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { WorkspacePlacementResolver } from '@core/features/workspaces/api/node/placement/workspace-placement-resolver';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import type { LocalProject } from '@core/primitives/projects/api';

const HOME = '/home/jona';
const BUILT_IN = '/home/jona/emdash/worktrees';

/** Raw setting text → its normalized root, or null when unusable. */
const PROJECT_OVERRIDES: Record<string, string | null> = {
  '~/project-wt': '/home/jona/project-wt',
  '/data/wt': '/data/wt',
  '  /spaced/wt  ': '/spaced/wt',
  'relative/never-works': null,
  '/data/wt/../moved': '/data/moved',
};
const HOST_ROOTS: Record<string, string | null> = {
  '~/host-wt': '/home/jona/host-wt',
  '/srv/wt': '/srv/wt',
  'also-relative': null,
};

const PROJECT_IDS = ['project-a', 'project-b'] as const;
type ProjectId = (typeof PROJECT_IDS)[number];

function makeProject(id: ProjectId): LocalProject {
  return {
    type: 'local',
    id,
    name: id,
    path: `${HOME}/emdash/repositories/${id}`,
    baseRef: 'main',
    repositoryWorkspaceId: null,
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };
}

type Settings = {
  project: Record<ProjectId, string | undefined>;
  host: string | undefined;
};
/** The settings, plus the pool segment first seen for each project. */
type Model = Settings & { pools: Partial<Record<ProjectId, string>> };
type Real = { resolver: WorkspacePlacementResolver; settings: Settings };

function makeReal(): Real {
  const settings: Settings = {
    project: { 'project-a': undefined, 'project-b': undefined },
    host: undefined,
  };
  const profile = createPathProfile({ style: 'posix' });
  const client = {
    files: { getHomeDir: async () => ({ path: hostPathFromNative(HOME), profile }) },
    hostSettings: {
      get: async () =>
        ok({
          settings: settings.host === undefined ? {} : { worktreeRoot: settings.host },
          parseError: false,
        }),
    },
  };
  const resolver = new WorkspacePlacementResolver({
    broker: { client: async () => ok(client as never) },
    getSettings: () => ({
      getWithMeta: (async () => ({ value: {}, defaults: {}, overrides: {} })) as never,
    }),
    findProjectByPath: async () => undefined,
    getStoredProjectWorktreeRoot: async (projectId) => settings.project[projectId as ProjectId],
  });
  return { resolver, settings };
}

function referenceRoot(model: Model, projectId: ProjectId): string {
  const override = model.project[projectId];
  if (override !== undefined && PROJECT_OVERRIDES[override]) return PROJECT_OVERRIDES[override];
  if (model.host !== undefined && HOST_ROOTS[model.host]) return HOST_ROOTS[model.host]!;
  return BUILT_IN;
}

class SetProjectOverride implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly projectId: ProjectId,
    readonly value: string | undefined
  ) {}
  check() {
    return true;
  }
  async run(model: Model, real: Real) {
    model.project[this.projectId] = this.value;
    real.settings.project[this.projectId] = this.value;
  }
  toString() {
    return `setProject(${this.projectId}, ${JSON.stringify(this.value)})`;
  }
}

class SetHostRoot implements fc.AsyncCommand<Model, Real> {
  constructor(readonly value: string | undefined) {}
  check() {
    return true;
  }
  async run(model: Model, real: Real) {
    model.host = this.value;
    real.settings.host = this.value;
  }
  toString() {
    return `setHost(${JSON.stringify(this.value)})`;
  }
}

class ResolveRoot implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly projectId: ProjectId,
    readonly pool: boolean
  ) {}
  check() {
    return true;
  }
  async run(model: Model, real: Real) {
    const project = makeProject(this.projectId);
    const expected = referenceRoot(model, this.projectId);
    if (this.pool) {
      const result = await real.resolver.resolveWorktreePool(project);
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data.slice(0, expected.length + 1)).toBe(`${expected}/`);
      const segment = result.data.slice(expected.length + 1);
      expect(segment).not.toContain('/');
      expect(segment.startsWith(`${this.projectId}-`)).toBe(true);
      expect(segment.length).toBeGreaterThan(this.projectId.length + 1);
      const seen = model.pools[this.projectId];
      if (seen === undefined) model.pools[this.projectId] = segment;
      else expect(segment).toBe(seen);
      const other = PROJECT_IDS.find((id) => id !== this.projectId)!;
      expect(segment).not.toBe(model.pools[other]);
    } else {
      expect(await real.resolver.resolveWorktreeRoot(project)).toEqual(ok(expected));
    }
  }
  toString() {
    return `${this.pool ? 'resolvePool' : 'resolveRoot'}(${this.projectId})`;
  }
}

const projectId = fc.constantFrom(...PROJECT_IDS);
const commands = fc.commands(
  [
    fc
      .tuple(
        projectId,
        fc.option(fc.constantFrom(...Object.keys(PROJECT_OVERRIDES)), { nil: undefined })
      )
      .map(([id, value]) => new SetProjectOverride(id, value)),
    fc
      .option(fc.constantFrom(...Object.keys(HOST_ROOTS)), { nil: undefined })
      .map((value) => new SetHostRoot(value)),
    fc.tuple(projectId, fc.boolean()).map(([id, pool]) => new ResolveRoot(id, pool)),
  ],
  { maxCommands: 25 }
);

describe('WorkspacePlacementResolver (property)', () => {
  it('resolves the worktree root from the current settings on every call', async () => {
    await fc.assert(
      fc.asyncProperty(commands, async (cmds) => {
        const setup = () => ({
          model: {
            project: { 'project-a': undefined, 'project-b': undefined },
            host: undefined,
            pools: {},
          } as Model,
          real: makeReal(),
        });
        await fc.asyncModelRun(setup, cmds);
      })
    );
  });
});

import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { Project } from '@core/primitives/projects/api';

// A macrotask runs only once the microtask queue is empty, so waiting for one drains every
// pending microtask, however long the chain (captured before any fake timers are installed).
const realSetImmediate = globalThis.setImmediate;
const drainMicrotasks = () => new Promise<void>((resolve) => realSetImmediate(() => resolve()));

/*
 * Law: attaching a project (createProvider) for any repository state is read-only on the
 * project's files, and its creation inspector answers "is this file cleanly tracked"
 * exactly as a reference over the git index and the status map's own entries, for every
 * file name — including names that collide with Object.prototype members.
 * Run count and seed come from tooling/vitest/setup-fast-check.mjs.
 *
 * Guards:
 * - pr3048 (625e24932a): project attach rewrote the repository's `.git/info/exclude`
 *   (emdash must not manage worktree `.emdash` state in the user's repo).
 * - pr3483 (da8b8fac52): a clean file named `constructor` or `toString` resolved to an
 *   inherited member of the status map and was not treated as cleanly tracked.
 */

type GitInspector = { isFileCleanlyTracked(filePath: string): Promise<boolean> };

const captured = vi.hoisted(() => ({ git: undefined as GitInspector | undefined }));

vi.mock('./settings/providers/host-project-settings-provider', () => ({
  HostProjectSettingsProvider: class {
    constructor(...args: unknown[]) {
      captured.git = (args[4] as { git: GitInspector }).git;
    }
    async ensure(): Promise<void> {}
  },
}));
vi.mock('./settings/project-settings-storage', () => ({ ProjectSettingsRepository: class {} }));
vi.mock('./settings/migrations/migrate-project-settings-on-attachment', () => ({
  migrateProjectSettingsOnAttachment: async () => undefined,
}));
vi.mock('./settings/repo-facts', () => ({
  createRepoFactsCache: () => ({ get: async () => ({}), dispose: async () => undefined }),
}));
vi.mock('@core/features/projects/api/node/project-provider', () => ({
  ProjectProvider: class {},
}));

const { createProvider } = await import('./create-project-provider');

type Status = 'unmodified' | 'modified' | 'added' | 'deleted' | 'untracked';
type FileCase = { indexed: boolean; entry: { index: Status; worktree: Status } | null };

const PROJECT_PATH = '/repo';
const statusValue = fc.constantFrom<Status>(
  'unmodified',
  'unmodified',
  'modified',
  'added',
  'deleted',
  'untracked'
);
const fileName = fc.oneof(
  fc.constantFrom(
    'constructor',
    'toString',
    'hasOwnProperty',
    'valueOf',
    '__proto__',
    'isPrototypeOf',
    '.emdash.json',
    'src/index.ts'
  ),
  fc.stringMatching(/^[a-z][a-z0-9_.-]{0,8}$/)
);
const files = fc.dictionary(
  fileName,
  fc.record({
    indexed: fc.boolean(),
    entry: fc.option(fc.record({ index: statusValue, worktree: statusValue }), { nil: null }),
  }),
  { maxKeys: 5 }
);
const excludeFile = fc.record({
  exists: fc.boolean(),
  content: fc.constantFrom('', '# local\n', '.emdash/\n', 'node_modules\n'),
  truncated: fc.boolean(),
});

function fakeRuntime(
  repo: Record<string, FileCase>,
  exclude: { exists: boolean; content: string; truncated: boolean },
  writes: string[]
) {
  const own = (key: string) => Object.prototype.hasOwnProperty.call(repo, key);
  const entries = Object.fromEntries(
    Object.entries(repo)
      .filter(([, file]) => file.entry !== null)
      .map(([name, file]) => [name, file.entry])
  );
  const git = {
    inspectPath: async () => ({ success: true, data: { kind: 'repository' } }),
    checkout: {
      getFile: async ({ path }: { path: string }) => ({
        success: true,
        data: { content: own(path) && repo[path].indexed ? 'content' : null },
      }),
      model: {
        state: () => ({ snapshot: async () => ({ data: { kind: 'ok', entries } }) }),
      },
    },
  };
  const ok = <T>(data: T) => ({ success: true as const, data });
  // Every read answers like a real repository with a `.git` directory; every other
  // filesystem verb is a write and is recorded.
  const fs = new Proxy(
    {
      stat: async () => ok({ type: 'directory' }),
      exists: async () => ok({ exists: exclude.exists }),
      readText: async () => ok({ content: exclude.content, truncated: exclude.truncated }),
      realPath: async (key: unknown) => ok(key),
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return async (input: { path?: unknown }) => {
          writes.push(`${prop}:${JSON.stringify(input?.path ?? input)}`);
          return ok(undefined);
        };
      },
    }
  );
  return {
    client: async () => ({
      success: true,
      data: {
        git,
        files: { fs, getHomeDir: async () => ({ path: { root: { kind: 'posix' } } }) },
        terminals: {},
        workspaceRegistry: {},
        hostSettings: {},
      },
    }),
  };
}

function reference(repo: Record<string, FileCase>, name: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(repo, name)) return false;
  const file = repo[name];
  if (!file.indexed) return false;
  return (
    file.entry === null ||
    (file.entry.index === 'unmodified' && file.entry.worktree === 'unmodified')
  );
}

async function settle(): Promise<void> {
  await drainMicrotasks();
}

describe('createProvider (property)', () => {
  it('is read-only on project files and inspects tracked files by own entry', async () => {
    await fc.assert(
      fc.asyncProperty(
        files,
        excludeFile,
        fc.constantFrom('local', 'ssh'),
        async (repo, exclude, type) => {
          const writes: string[] = [];
          captured.git = undefined;
          const project = {
            type,
            id: 'project-1',
            name: 'Project',
            path: PROJECT_PATH,
            baseRef: 'main',
            repositoryWorkspaceId: null,
            createdAt: '',
            updatedAt: '',
            ...(type === 'ssh' ? { connectionId: 'conn-1' } : {}),
          } as Project;
          const fetch = { start: vi.fn(), stop: vi.fn() };
          const result = await createProvider(
            {
              db: {} as never,
              createGitRepository: () => ({ getBaseRemote: async () => null }) as never,
              createGitRepositoryFetch: () => fetch,
              ensureAbsoluteDir: async () => ({ success: true, data: undefined }),
              runtimes: fakeRuntime(repo, exclude, writes) as never,
              getProjectDefaults: async () => ({ tmuxByDefault: false }),
              taskSessions: { teardownAllForProject: async () => undefined },
            },
            project
          );
          await settle();
          expect(result.success).toBe(true);
          expect(writes).toEqual([]);

          const inspector = captured.git as GitInspector | undefined;
          expect(inspector).toBeDefined();
          for (const name of [...Object.keys(repo), 'constructor', 'toString', 'missing.txt']) {
            expect(
              await inspector!.isFileCleanlyTracked(`${PROJECT_PATH}/${name}`),
              `isFileCleanlyTracked(${JSON.stringify(name)})`
            ).toBe(reference(repo, name));
          }
        }
      )
    );
  });
});

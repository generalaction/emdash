/**
 * Property: the desktop project settings authority behaves like a per-field register map
 * over the stored JSON row, and only ever stores and returns a normalized branch prefix.
 *
 * Model-based (`fc.commands`) over the real `DesktopProjectSettingsAuthority` with an
 * in-memory storage row. The row starts from an arbitrary historical shape (raw branch
 * prefix as typed, legacy `remote` / `worktreeDirectory` / auto-run keys, or nothing).
 *
 * Laws, after every command:
 *  - after a patch sets `branchPrefix` to the typed text t, the raw stored JSON holds
 *    exactly `normalizeBranchPrefix(t)` (write-side normalization); a patch of any other
 *    field rewrites the stored prefix p as `normalizeBranchPrefix(p)` (the row is re-read
 *    through the normalizing reader);
 *  - `read()` returns, for every git-identity field, the last value patched (null/undefined
 *    clears it), the branch prefix as `normalizeBranchPrefix(raw stored)` (read-side
 *    normalization), integration accounts merged per provider,
 *    `tmux` as last patched — independently of the order other fields were patched in;
 *  - legacy auto-run keys present in the starting row survive every patch (they are the
 *    lifecycle migration's source until its finalizer runs);
 *  - `read()` of a row whose raw prefix is not normalized already returns it normalized.
 * (This property does not cover whether read equals stored, i.e. whether
 * `normalizeBranchPrefix` is idempotent: generated prefixes are not limited to idempotent ones,
 * so that law is not asserted.)
 *
 * Guards:
 *  - 4e5a7ca30d (#3375) the project branch prefix override was stored as typed (" /team/ ")
 *    and produced invalid branch names;
 *  - 06b3bfa56d a prefix stored before write normalization (or edited by hand) was read
 *    back unnormalized.
 */
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { normalizeBranchPrefix } from '@core/primitives/tasks/api';
import { DesktopProjectSettingsAuthority } from './durable-project-settings';
import type { ProjectSettingsStorage, StoredProjectSettings } from './project-settings-storage';

const GIT_FIELDS = ['baseRemote', 'pushRemote', 'agentGitCredentials', 'branchPrefix'] as const;
type GitField = (typeof GIT_FIELDS)[number];

type Model = {
  /** Raw values as the row should store them (branch prefix normalized once on write). */
  git: Partial<Record<GitField, string>>;
  accounts: Record<string, unknown>;
  tmux: boolean | undefined;
  legacyKeys: string[];
  prefixPatched: boolean;
};
type Real = { authority: DesktopProjectSettingsAuthority; row: StoredProjectSettings };

const prefixText = fc
  .array(fc.constantFrom('/', ' ', 'team', 'a', '-', '.', '\t', 'x/y'), { maxLength: 6 })
  .map((parts) => parts.join(''));
const remote = fc.constantFrom('origin', 'upstream', 'fork');
const credentials = fc.constantFrom('effective-account', 'system', 'none');
const account = fc.oneof(
  fc.constant(null).map(() => ({ kind: 'none' as const })),
  fc.constantFrom('acc-1', 'github.com:42').map((accountId) => ({
    kind: 'account' as const,
    accountId,
  }))
);

/** Every patch re-reads the row through the normalizing reader before writing it back. */
function rewritten(m: Model): void {
  if (m.git.branchPrefix !== undefined) m.git.branchPrefix = normalized(m.git.branchPrefix);
  m.prefixPatched = true;
}

function fail(message: string): never {
  throw new Error(message);
}

/**
 * The model normalizes with `normalizeBranchPrefix`, checked here against an independent
 * statement of what a normalized prefix is: it neither starts nor ends with '/', and the typed
 * text, with surrounding whitespace removed, is that prefix wrapped only in '/' characters.
 */
function normalized(text: string): string {
  const out = normalizeBranchPrefix(text);
  const trimmed = text.trim();
  const at = trimmed.indexOf(out);
  const onlySlashes = (s: string) => s.split('/').every((part) => part === '');
  if (
    out.startsWith('/') ||
    out.endsWith('/') ||
    at === -1 ||
    !onlySlashes(trimmed.slice(0, at)) ||
    !onlySlashes(trimmed.slice(at + out.length))
  ) {
    fail(`normalizeBranchPrefix(${JSON.stringify(text)}) = ${JSON.stringify(out)}`);
  }
  return out;
}

class PatchGit implements fc.AsyncCommand<Model, Real> {
  constructor(readonly stored: Partial<Record<GitField, string | null>>) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const result = await r.authority.patch('project-1', {
      gitIdentity: { stored: this.stored } as never,
    });
    if (!result.success) fail(`patch failed: ${JSON.stringify(result.error)}`);
    rewritten(m);
    // A git-identity patch normalizes the resulting prefix once more on write.
    if (!Object.hasOwn(this.stored, 'branchPrefix')) rewritten(m);
    for (const [field, value] of Object.entries(this.stored) as Array<[GitField, string | null]>) {
      if (value === null || value === undefined) delete m.git[field];
      else m.git[field] = field === 'branchPrefix' ? normalized(value) : value;
    }
    await verify(m, r);
  }
  toString = () => `patchGit(${JSON.stringify(this.stored)})`;
}

class PatchAccounts implements fc.AsyncCommand<Model, Real> {
  constructor(readonly stored: Record<string, unknown>) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const result = await r.authority.patch('project-1', {
      integrationAccounts: { stored: this.stored } as never,
    });
    if (!result.success) fail('patch failed');
    rewritten(m);
    for (const [provider, value] of Object.entries(this.stored)) {
      if (value === null || value === undefined) delete m.accounts[provider];
      else m.accounts[provider] = value;
    }
    await verify(m, r);
  }
  toString = () => `patchAccounts(${JSON.stringify(this.stored)})`;
}

class PatchTmux implements fc.AsyncCommand<Model, Real> {
  constructor(readonly tmux: boolean | null) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const result = await r.authority.patch('project-1', {
      placement: { stored: { tmux: this.tmux } } as never,
    });
    if (!result.success) fail('patch failed');
    rewritten(m);
    m.tmux = this.tmux ?? undefined;
    await verify(m, r);
  }
  toString = () => `patchTmux(${this.tmux})`;
}

async function verify(m: Model, r: Real): Promise<void> {
  const raw = JSON.parse(r.row.baseProjectSettingsJson) as Record<string, unknown>;
  if (m.prefixPatched && raw.branchPrefix !== m.git.branchPrefix) {
    fail(
      `stored branch prefix ${JSON.stringify(raw.branchPrefix)}, expected ${JSON.stringify(m.git.branchPrefix)}`
    );
  }
  for (const key of m.legacyKeys) {
    if (!(key in raw)) fail(`legacy key ${key} was dropped before its finalizer`);
  }
  const read = await r.authority.read('project-1');
  if (!read.success) fail('read failed');
  const git = read.data.gitIdentity.stored as Record<string, unknown>;
  for (const field of GIT_FIELDS) {
    const stored = m.git[field];
    const expected = field === 'branchPrefix' && stored !== undefined ? normalized(stored) : stored;
    if (git[field] !== expected) {
      fail(`read ${field}=${JSON.stringify(git[field])}, expected ${JSON.stringify(expected)}`);
    }
  }
  if (JSON.stringify(read.data.integrationAccounts.stored) !== JSON.stringify(m.accounts)) {
    const sortKeys = (o: Record<string, unknown>) =>
      JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))));
    if (sortKeys(read.data.integrationAccounts.stored) !== sortKeys(m.accounts)) {
      fail(`accounts ${JSON.stringify(read.data.integrationAccounts.stored)} ≠ model`);
    }
  }
  const tmux = (read.data.placement.stored as { tmux?: boolean }).tmux;
  if (tmux !== m.tmux) fail(`tmux ${tmux} ≠ model ${m.tmux}`);
}

const gitPatch = fc.record(
  {
    baseRemote: fc.option(remote, { nil: null }),
    pushRemote: fc.option(remote, { nil: null }),
    agentGitCredentials: fc.option(credentials, { nil: null }),
    branchPrefix: fc.option(prefixText, { nil: null }),
  },
  { requiredKeys: [] }
);

const commands = [
  gitPatch.map((p) => new PatchGit(p as Partial<Record<GitField, string | null>>)),
  gitPatch.map((p) => new PatchGit(p as Partial<Record<GitField, string | null>>)),
  fc
    .dictionary(fc.constantFrom('github', 'jira', 'linear'), fc.option(account, { nil: null }), {
      maxKeys: 2,
    })
    .map((p) => new PatchAccounts(p)),
  fc.option(fc.boolean(), { nil: null }).map((t) => new PatchTmux(t)),
];

const startRow = fc.record({
  branchPrefix: fc.option(prefixText, { nil: undefined }),
  legacyAutoRun: fc.boolean(),
  legacyRemote: fc.boolean(),
});

describe('DesktopProjectSettingsAuthority (property)', () => {
  it('stores per-field last writes and only a normalized branch prefix', async () => {
    await fc.assert(
      fc.asyncProperty(
        startRow,
        fc.commands(commands, { maxCommands: 12 }),
        async (start, cmds) => {
          const initial: Record<string, unknown> = {};
          if (start.branchPrefix !== undefined) initial.branchPrefix = start.branchPrefix;
          if (start.legacyAutoRun) initial.autoRunSetupScriptOnTaskCreation = true;
          if (start.legacyRemote) initial.remote = 'origin';
          const row: StoredProjectSettings = {
            baseProjectSettingsJson: JSON.stringify(initial),
            shareableProjectSettingsJson: '{}',
            legacyConfigMigratedAt: null,
          };
          let present = true;
          const storage: ProjectSettingsStorage = {
            get: async () => (present ? row : undefined),
            insertIfMissing: async () => {
              present = true;
            },
            mutate: async (_id, patch) => {
              Object.assign(row, patch(row));
              return row;
            },
          };
          const authority = new DesktopProjectSettingsAuthority(storage);
          const model: Model = {
            git: {
              ...(start.branchPrefix !== undefined ? { branchPrefix: start.branchPrefix } : {}),
              ...(start.legacyRemote ? { baseRemote: 'origin' } : {}),
            },
            accounts: {},
            tmux: undefined,
            legacyKeys: start.legacyAutoRun ? ['autoRunSetupScriptOnTaskCreation'] : [],
            prefixPatched: false,
          };
          const real = { authority, row };
          await verify(model, real);
          await fc.asyncModelRun(() => ({ model, real }), cmds);
        }
      )
    );
  });
});

# Worktrees

## Main Files

- `packages/core/src/runtimes/workspace-registry/` (creation pipeline, lifecycle steps, activation)
- `packages/core/src/runtimes/scripts/` (lifecycle script execution)
- `packages/core/src/runtimes/host-settings/` (per-host defaults)
- `src/core/features/workspaces/` (desktop wire controllers and UI)
- `.emdash.json`

## Current Behavior

- task worktrees are created under the project's DB-backed worktree directory setting
- branch prefix defaults to `emdash` and is configurable in app settings; a project can override it
  (including no prefix) in its Project settings
- generated task branch names use the configured prefix plus a random suffix by default; app repository settings can disable only the random suffix
- worktree creation is managed by the project provider pattern
- creation runs a fast foreground pipeline (`inspect → resolve-base → add-worktree → verify`);
  the base ref is fetched only when it is not locally resolvable
- registry verbs that wait on host work with no fixed bound (creation, activation, deactivation,
  removal, update, step retry, usage, artifact cleaning) declare `callTimeoutMs: 0` in the
  contract, so desktop, automation, and workspace-server callers wait for the result instead
  of timing out after 30s; a lost connection still fails the call
- a `createWorktree` for a workspace whose creation is still running joins that run (same
  result, no second git pipeline); completed and interrupted creations replay as before
- when a stale git registration (worktree directory deleted out-of-band) blocks the requested
  path or branch, `inspect` runs `git worktree prune`; locked registrations are kept, and
  working-tree files are never deleted (removing by path could hit a concurrent recreation)
- a failed creation rolls back only what that attempt provably made. The worktree is added with
  `git worktree add --lock --reason <attempt>` and unlocked as the last step, so it is recognized
  even when a `post-checkout` hook fails the add; the branch is deleted only while it still points
  at the commit it was created at and no worktree uses it (an empty `--no-checkout` worktree holds
  it during the delete, so nobody can check it out meanwhile). Without that proof the debris stays:
  Git before 2.33 (no `--reason`), or a checkout failure, where Git removes the worktree but
  keeps the new branch. Reusing a worktree clears a lock left by an interrupted creation
- `fetchBranch` fetches into a private `refs/emdash/create/<uuid>` ref and then creates the branch
  only if it does not exist; a branch somebody else created meanwhile is reused unchanged
- deleting a worktree the registry created finishes a removal git left half done (admin entry
  gone, directory and its `.git` file still there): the directory is removed only after the
  checks in `leftoverRemovalRefusal` pass (no overlap with the repository, a listed worktree or
  another registered workspace; no nested `.git`, mount point or unreadable directory below
  it; scan bounded); a refusal says what was found. Registered or adopted worktrees are never
  removed this way. The Workspaces delete dialog states a worktree's uncommitted changes, or
  that a worktree Git cannot read may hold some
- the Delete task dialog reads its stakes again on every opening. A worktree whose status was never
  observed counts as unknown, not clean, and the dialog says so; if the check itself fails it
  offers Retry and keeps the worktree
- newly created task branches use `git worktree add --no-track`; the selected base ref is a
  starting point, not the branch's upstream
- gitignored files named in `preservePatterns` are copied from the repository into the new
  worktree as a durable background step, using copy-on-write (`cp -c` on APFS,
  `--reflink=auto` on Linux) with a plain-copy fallback; nothing is copied without
  configured patterns
- deleting, deactivating or cleaning a workspace first stops its running artifact copy and
  waits for it (a cancelled `cp` is awaited until it exits), so nothing is written into a
  worktree being removed; if the copy has not stopped within 30 s, the delete or clean is refused
  as busy and nothing is removed. A stopped copy returns to `pending` and replays on the next
  activation; deactivation no longer waits for an unfinished copy. A task deleted while its worktree
  could not be removed shows "Worktree not removed"; the workspace stays under Project →
  Workspaces for a retry
- there are no built-in preserve defaults: the `.env` family is no longer copied
  automatically — projects that relied on it must add `preservePatterns` (behavior
  change in workspace-lifecycle-v2; `excludePatterns` was removed at the same time and
  stale keys are silently ignored)
- Create Task (and the automation form) leaves the new task branch unpublished by default when
  the project has no push remote, and waits for the remote list to load before settling that
  default. If publishing is on and there is no push remote, Create stays disabled and the
  dialog footer says to add a remote or turn off publishing; nothing is created. A publishing
  choice belongs to the selected project and is dropped when the project changes.
- branch publication carries the resolved project `pushRemote` as an explicit durable target;
  a successful push establishes that remote's same-named branch as upstream
- branch publication and ref freshening run as durable background steps; a failed push surfaces
  as a "branch not pushed" task state with a manual retry
- Workspaces-view disk usage is measured by the registry: one walk per workspace, shared by
  concurrent callers and cached for 5 minutes; a workspace nested inside another one measured in
  the same request counts only in its own row; closing the view cancels walks still running

## Historical CoW benchmark

The throwaway CoW worktree prototype measured these scenarios on APFS in August 2026.
The shipped creation pipeline uses the simpler worktree flow described above.

| Scenario | Total | Notes |
|---|---:|---|
| Baseline `git worktree add` | 0.6–1.6s | no node_modules — dependencies need a full install |
| Full snapshot, `cp -cR` engine | 58s | userspace per-file clone is the bottleneck |
| Full snapshot, `clonefile(2)` engine | 8.1s | kernel-recursive directory clone; Git plumbing is about 1s |
| Full snapshot, clonefile plus copied-index/checkStat=minimal | 9.6s | refresh improves but reset pays the cost back |
| Hybrid worktree plus clonefile of node_modules | 4.3s | no index tricks, clone only ignored artifacts |

The measurements established that the hybrid approach was fastest and simplest.

## `.emdash.json`

`.emdash.json` stores optional shareable project settings. Supported runtime keys:

- `preservePatterns` (gitignored files deliberately carried into new worktrees; empty unless configured)
- `scripts.prepare`
- `scripts.setup`
- `scripts.run`
- `scripts.teardown`
- `shellSetup` (per-workspace override of the host-settings default; the per-project DB
  field was retired)

The `scripts.*` commands and `shellSetup` run only after approval on each host; see
[Team Command Approval](../architecture/settings.md#team-command-approval).

Base project settings are DB-backed Project Settings, not runtime `.emdash.json` keys:

- `worktreeDirectory`
- `defaultBranch`
- `baseRemote`
- `pushRemote`
- `tmux`

Host-local project settings are stored by the workspace registry and are not written to
`.emdash.json`:

- `env` (variables injected into new task terminals, lifecycle scripts, and TUI/ACP agent
  processes; Emdash-owned `EMDASH_*` task metadata takes precedence)

Host-level defaults (`shellSetup`, `worktreeRoot`, `tmux`) live in the host-settings
runtime (`packages/core/src/runtimes/host-settings/`), stored as a JSON file in the
host's emdash data directory and editable from the machines/system settings UI.
Precedence is per-project DB override, then host settings, then app defaults.

## Rules

- do not hardcode worktree paths; use service helpers
- use lifecycle config for repo-specific bootstrap and teardown behavior
- `scripts.prepare` is blocking and runs after the workspace exists but before task providers,
  conversations, setup scripts, or run scripts start; keep it idempotent
- `scripts.prepare`, `scripts.setup`, and `scripts.run` wait for the background artifact copy to
  settle before running, since they may consume preserved files
- `scripts.setup` and `scripts.run` are runtime-triggered after `scripts.prepare` succeeds; they do
  not block task readiness
- lifecycle scripts execute in the dedicated scripts runtime
  (`packages/core/src/runtimes/scripts/`) on the host: PTY-backed, one run per
  (workspace, script), with provenance (`activation`/`manual`/`retry`), per-run timeouts,
  and a stop verb; the workspace registry observes runs and mirrors them into durable
  lifecycle steps for the Activity timeline
- project environment variables are resolved by the workspace registry and passed explicitly to
  every launch path; exports performed by one lifecycle shell do not mutate sibling or later
  processes
- `shellSetup` runs inside each PTY before the interactive shell starts; the workspace's
  `.emdash.json` value overrides the host-settings default. Lifecycle commands and `shellSetup`
  are opaque strings run together in the default shell selected by the host-owned runtime at
  execution time; repository authors own their portability.
- tmux wrapping has an app level default but is also project-configurable in Project Settings
  and affects PTY lifecycle behavior. It is always disabled for local Windows sessions without
  deleting the stored preference.
- `preservePatterns` never copies tracked files or `.emdash.json`

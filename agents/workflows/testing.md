# Testing And Validation

All paths are relative to `apps/emdash-desktop/`.

## Core Local Gate

Run these before merging (from the repo root or `apps/emdash-desktop/`):

```bash
pnpm run format
pnpm run lint
pnpm run typecheck
pnpm run test
```

## Test Commands

`pnpm test` at the repository root runs every package's default test suite.
Inside an app or package directory it runs only that package's suite. From the
root, `pnpm --filter @emdash/plugins test` runs only the selected package's suite.
All three routes use Nx to prepare required builds automatically; dependency
builds do not cause dependency tests to run. Nx is installed by `pnpm install`.

Pass test-file paths or Vitest options after `test --`, for example
`pnpm --filter @emdash/emdash-desktop test -- --project scripts`. The separator
prevents Nx from consuming flags that both tools recognize, such as `--project`.
Direct `pnpm exec vitest` is an advanced debugging escape hatch that bypasses
prerequisite preparation.

Existing suite boundaries remain unchanged: fixture generation, performance
measurements, benchmarks, and the opt-in remote integration flow remain explicit
commands. Specialized test commands also prepare prerequisite builds. Watch and
other specialized test targets do not cache their results, while their builds
can use the Nx cache.

## Test Layout

- main-process tests: colocated in `src/main/core/**/*.test.ts`
- renderer unit tests: `src/renderer/tests/`
- renderer browser tests: `src/renderer/tests/browser/` (run via Playwright)

## Current Setup

- Vitest config is in `vitest.config.ts` (separate from the build config in `electron.vite.config.ts`).
- Six test projects:
  - `node` — `src/**/*.test.ts` excluding `_*` dirs, browser tests, migration tests, `*.db.test.ts`, and `src/main/db/legacy-port/**/*.test.ts`
  - `main-db` — `src/main/core/**/*.db.test.ts` and `src/main/db/legacy-port/**/*.test.ts` against real SQLite
  - `fixtures` — fixture generator, run via `pnpm run db:fixtures`
  - `migrations` — `src/main/db/tests/migrations/**`, run via `pnpm run test:migrations`
  - `scripts` — release, support, and developer-command tests under `scripts/`
  - `browser` — `src/renderer/tests/browser/**/*.test.{ts,tsx}` via Playwright
- `pnpm run test` runs every project except `fixtures` (`node`, `main-db`,
  `migrations`, `scripts`, and `browser`). Setting `EMDASH_TEST_SKIP_BROWSER=1`
  omits the Playwright-backed `browser` project locally; CI omits it unless
  `EMDASH_TEST_BROWSER_IN_CI=1` is set.
  `pnpm run test` runs the app `browser` project in one process, which can abort on
  Playwright's object limit (see [Running The Browser Projects](#running-the-browser-projects)).
  For a dependable local run, use `EMDASH_TEST_SKIP_BROWSER=1 pnpm run test` and then the
  sharded browser commands in that section.
- Tests use per-file `vi.mock()` setup.
- Integration-style tests create temporary repos and worktrees in `os.tmpdir()`.
- `tooling/vitest/setup-isolated-home.mjs` (repo root) gives every test file in the app's `node`,
  `main-db`, `fixtures`, and `migrations` projects, `@emdash/core`, and `@emdash/workspace-server`
  its own empty `HOME` with a minimal global git config, drops inherited `GIT_*` and XDG home
  variables, and on Windows moves `APPDATA` and `LOCALAPPDATA` into that home (`isolateHomeEnv` in
  `tooling/vitest/isolated-home.mjs`). Tests there never see the developer's git config or write
  to `~/.emdash`, `~/.ssh`, and the like. A test that is about home-directory behavior builds its
  own environment. The app's `scripts` project and `@emdash/plugins` run the real pnpm/Nx
  toolchain and keep the developer's home.

## Property Tests

Property tests use [fast-check](https://fast-check.dev/), a dev dependency of every package that
runs Vitest.

- Name the file `*.property.test.ts` and put it next to the code, in the package's existing Vitest
  project. A desktop property that needs real SQLite is `*.property.db.test.ts`, so it runs in the
  `main-db` project (which matches `*.db.test.ts` in the directories it lists) and the `node`
  project skips it. Start it with a comment stating the law and, when it guards past bugs, each fix's hash
  and one phrase about the bug.
- Do not pass `numRuns` or `seed` to `fc.assert`. `tooling/vitest/setup-fast-check.mjs`, loaded by
  every node-environment Vitest project, sets them once: `FC_NUM_RUNS` runs per property
  (default 100), and the seed from `FC_SEED`, fixed to a constant when `CI` is set and random
  otherwise. Both variables are Nx test inputs, so a changed value is never served from the
  cache. Browser projects do not load the file.
- A repeated `pnpm run test` with nothing changed is answered from the Nx cache, so it samples no
  new inputs. For a fresh random sample, bypass the cache
  (`pnpm exec nx test @emdash/core --skip-nx-cache`) or run Vitest directly in the package
  (`pnpm exec vitest run src/path/to/file.property.test.ts`); for a wider search, add
  `FC_NUM_RUNS=2000` (or more) to either.
- A failing property prints the shrunk counterexample and a line such as
  `{ seed: 573746601, path: "3:1:1:2", endOnFailure: true }`. To replay exactly that case, pass
  the object as the second argument of the failing `fc.assert` while you debug (do not commit
  it). To replay the whole run, set `FC_SEED=<seed>` and filter to the test with `-t`.
- Before handing off, run a new property with `FC_NUM_RUNS=2000`, and keep it under about two
  seconds at the default 100 runs.
- A slow property's timeout: `Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100))`
  ms, never a fixed long one, with `interruptAfterTimeLimit` at 80% of it and `markInterruptAsFailure`.
- No wall-clock waits: drive time with `createManualClock` from `@emdash/shared/testing`, explicit
  events, or fake timers, never with `setTimeout` sleeps or polling.
- Do not leave `vi.useFakeTimers()` active around an `fc.assert(fc.asyncProperty(...))`. When a
  failing counterexample holds a pending promise, fast-check formats it with the global
  `setTimeout(..., 0)`; under fake timers that never fires, so the test hangs until Vitest's
  timeout and the seed and counterexample are lost. Prefer `createManualClock`, or install fake
  timers inside the predicate and restore them in a `finally` (`vi.useRealTimers()`), which also
  keeps timers from leaking between runs and shrink steps.
- Test state machines (stores, sessions, queues, registries) model-based with `fc.commands` and
  `fc.modelRun` (or `fc.asyncModelRun`): each command checks its precondition against a small
  model, applies itself to the model and the real object, and asserts they agree.
- Bias generators toward the characters and shapes that matter (separators, quotes, empty
  values, Unicode) rather than relying on uniform strings to find them.
- A property claims a past bug only if it fails, with a counterexample recognisable as that bug,
  when the fix is reverted (`git revert -n <hash>`, or the defect reintroduced by hand). A
  property that passes with the fix reverted does not guard that bug.

## CI Notes

- `.github/workflows/code-consistency-check.yml` uses `nx affected` to enforce
  format:check, typecheck, lint, and test only for projects touched by the PR. Nx
  computes the affected set using `nrwl/nx-set-shas` and the PR base/head SHAs.
- CI installs with `--ignore-scripts`, so the workflow explicitly installs the
  native side project (`pnpm --dir apps/emdash-desktop/tooling/node-deps install`)
  for the DB-backed Vitest projects. It also rebuilds and load-checks `node-pty`
  from `@emdash/core`, a workspace that declares the dependency. Vitest omits the
  Playwright-backed `browser` projects (app and chat-ui) when it detects CI, so this
  workflow's `test` job does not run them.
- `.github/workflows/browser-tests.yml` runs those `browser` projects in a separate
  workflow, only for the affected ones among `@emdash/chat-ui` and `@emdash/emdash-desktop`
  (or both when the workflow file itself changes). It sets `EMDASH_TEST_BROWSER_IN_CI=1`,
  which brings the `browser` projects back under `CI` (`EMDASH_TEST_SKIP_BROWSER` still
  wins). Each job installs the Chromium headless shell and its system dependencies and
  builds the workspace packages. chat-ui runs in one job; the app project runs its 34
  shards across a matrix of 4 jobs, every 4th shard per job and one Vitest process per
  shard.
- The full suite (including `browser` projects) is still expected locally before merging.
  Run the app `browser` project sharded, as described below.

## Running The Browser Projects

The app `browser` project and the chat-ui `browser` project run in Playwright's
Chromium. The browser build must match the pinned `playwright-core`.

1. Install the browser into the user cache (`~/.cache/ms-playwright`) from
   `apps/emdash-desktop/`: `pnpm exec playwright install chromium`. `pnpm run doctor`
   checks only that the binary exists, not that it starts.
2. Install the system libraries Chromium links against. These are the same ones
   Electron uses (glib, nss/nspr, atk/at-spi, dbus, cups, expat, xcb/X11 and its
   extensions, xkbcommon, gbm, alsa, cairo, pango, udev). On Debian or Ubuntu run
   `pnpm exec playwright install-deps chromium`, which asks for `sudo` itself (running
   `sudo pnpm …` can fail when `sudo` resets `PATH`). On NixOS, put those libraries on
   `NIX_LD_LIBRARY_PATH` (nix-ld) and set `PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1`,
   because Playwright's `ldd`-based host check cannot see nix-ld paths. Export both in the
   shell that runs the tests. No GPU or display is needed: tests run headless and fall
   back to software rendering.
3. Build the workspace packages once, and again after changing one, by running
   `pnpm run build` from the repository root. In `apps/emdash-desktop/`, `pnpm run build`
   runs only `electron-vite build` and does not build them. An `nx` target of the app also
   builds them first, for example `pnpm exec nx typecheck @emdash/emdash-desktop`. Don't use
   the app's `test` target for this: it runs the `browser` project unsharded (see below).
   Direct `vitest` calls do not build the packages.
4. Leave `CI` and `EMDASH_TEST_SKIP_BROWSER` unset. With either one set, both configs drop
   their `browser` projects, and `vitest --project browser` fails with
   `No projects matched the filter "browser"`. To keep them with `CI` set, as
   `browser-tests.yml` does, also set `EMDASH_TEST_BROWSER_IN_CI=1`.

Commands (run them from the package directory named in each comment):

```bash
# apps/emdash-desktop: one file, then the whole project, about three files per process
pnpm exec vitest run --project browser src/renderer/tests/browser/xterm-host.test.ts
failed=0
for k in $(seq 1 34); do pnpm exec vitest run --project browser --shard=$k/34 || failed=1; done
test "$failed" = 0  # non-zero if any shard failed
# packages/chat-ui: whole project (about 10 s), or one file
pnpm exec vitest run --project browser
pnpm exec vitest run --project browser src/table.contract.test.tsx
```

Run the whole app project in shards. In one process, the run dies partway through with
`route.fulfill: The object has been collected to prevent unbounded heap growth`. This is
not caused by worker count, port, or memory: it fails with `--maxWorkers=1` too.
Vitest keeps one Playwright page per worker for the whole run. Every `vi.mock` adds a
context route, so every module request becomes a Playwright `Route` object that lives as
long as the page. Routing also disables the HTTP cache, so each UI test file fetches
about 2,000 modules, most of them pre-bundled dependency chunks. Playwright keeps at most
10,000 of these objects per connection. Past that it disposes the oldest, and the run
hits an unhandled rejection when one of those is still being fulfilled. About five
UI-heavy files in one process are enough. Each shard is a separate process with its own
browser connection, and three files stay well below the limit. Six shards were not
enough: which files share a shard depends on a hash of their paths.

A failed module fetch from the test server has been seen once: one shard ended after a
few seconds with `Failed to import test file …` caused by `TypeError: Failed to fetch
dynamically imported module: http://localhost:63315/src/…` in two unrelated files, and
passed on three re-runs. If it happens, re-run that shard. If it happens again, keep that
shard's full log, run the re-run with `DEBUG=vite:*` and `VITEST_PW_DEBUG=1` (logs failed
browser requests), and record whether another Vitest browser run was using port 63315.

## Focused Validation

- after IPC/RPC changes: rerun the affected Vitest file and confirm the controller is wired in `src/main/rpc.ts`
- after worktree or PTY changes: rerun the closest `src/main/core/` test files
- after schema changes: run `pnpm run db:fixtures` and `pnpm run test:migrations`

# Providers

## Source Of Truth

- `packages/plugins/src/agents/registry.ts`
- `packages/plugins/src/agents/impl/`
- `src/main/core/dependencies/dependency-managers.ts`
- `src/main/core/pty/`

## Current Providers (38)

codex, claude, grok, devin, qwen, qoder, droid, antigravity, cursor, copilot, amp, commandcode, opencode, hermes, charm, auggie, goose, kimi, kilocode, kiro, rovo, cline, codebuddy, continue, codebuff, freebuff, mistral, muse, jules, junie, oh-my-pi, pi, prime-agent, autohand, letta, mimocode, zero, bob

## Current ACP-Capable Providers (24)

codex, claude, opencode, grok, devin, qwen, qoder, droid, cursor, copilot, hermes, auggie, goose, kimi, kilocode, kiro, cline, mistral, junie, mimocode, oh-my-pi, prime-agent, codebuddy, bob

## Provider Metadata Includes

- provider metadata and icon assets
- PATH host dependency definitions and optional self-update argv descriptors
- prompt delivery behavior
- auto-approve, ACP, hooks, MCP, model, session, trust, and plugin capabilities

## Agent Hooks And Notifications

Agent activity, completion, and attention states come from explicit hooks or plugins
installed by the `tui-agents` runtime in `packages/core/src/runtimes/tui-agents/`. Emdash
does not infer agent status from terminal output. If a provider has no hook/plugin integration
for an event, the renderer should not show or notify an inferred status for that event.

ACP conversations project agent status from runtime session summaries. Pending permission
requests set `awaiting-input`, including requests already present on first observation.
Resolving the final request restores `working` if generation continues and the session is
not cancelling. The task and conversation indicators consume this projected status.

Provider-injected transcript notifications are normalized by the provider plugin, not by the
Markdown renderer. Claude monitor envelopes become passive `notification` items; they do not open
user turns, settle foreground work, or mark an idle session as generating. Task envelopes with a
tool-use id, an explicit known status, and no `event` field update subagent state. The
`stopped`, `killed`, `cancelled`, and `canceled` mappings apply only to these correlated
notifications. Correlated notifications may contain unknown well-formed fields. Missing or
unknown statuses must not default to running. Passive notifications stay strict, reject unknown
fields, and never show `usage` metadata. Incomplete or unrecognized envelopes remain readable
message text: chat-ui renders HTML/XML nodes literally instead of dropping them or executing
markup. A stopped background shell currently follows the correlated mapping and settles as
failed when its Bash tool-use id is present. Distinguishing a stopped shell from a cancelled
agent requires reducer knowledge of which tool-use ids represent agents.

Shipped hook integrations install into user-global provider configuration, never into a task
worktree. The provider behavior resolves its root from the same allowlisted environment passed to
the CLI, including provider-specific home overrides and XDG/APPDATA conventions. Paths returned by
hook and file-drop behaviors are relative to that root. `scope: 'workspace'` remains available as
an extension escape hatch, but no built-in provider uses it.

Managed config entries include an Emdash hook-config version marker. On session startup the
installer checks the complete expected entry set before taking a per-root write lock, checks again
under the lock, and writes only when missing or stale. Existing JSON or TOML that cannot be parsed
is left untouched and reported through logging. Global hooks are harmless in sessions outside
Emdash: their commands exit successfully when the Emdash hook server environment is absent.
On Windows each hook command is a single `powershell.exe ... -EncodedCommand` call, because agents
run hooks through Git Bash, cmd.exe or PowerShell. Do not wrap it in `cmd.exe /c` or add
`/`-style switches, redirects, or quotes: Git Bash rewrites `/c` into a path, and cmd.exe then
reads the hook payload from stdin as commands.

The global roots used by the built-in integrations are:

| Providers | Root behavior |
| --- | --- |
| Auggie, CodeBuddy, Command Code, Qoder, Grok, Amp, Kilo, Droid, Goose | Fixed home roots (`~/.augment`, `~/.codebuddy`, `~/.commandcode`, `~/.qoder`, `~/.grok`, `~/.amp`, `~/.kilo`, `~/.factory`, `~/.agents`) |
| Claude, Codex, Copilot, Qwen, Kimi, Kiro, Mistral Vibe | Provider home env override with a home fallback |
| OpenCode, MiMoCode, Devin | Provider override where supported, then XDG config on POSIX or APPDATA on Windows |
| Pi | `$PI_CODING_AGENT_DIR` with `~/.pi/agent` fallback |
| Oh My Pi | `$PI_CODING_AGENT_DIR`, then `$PI_CONFIG_DIR`, with `~/.omp/agent` fallback |
| Prime Agent | `$PRIME_AGENT_CODING_AGENT_DIR` with `~/.prime/agent` fallback |
| Antigravity CLI | `~/.gemini/config` |
| Muse Code | `$XDG_CONFIG_HOME/muse`, falling back to `~/.config/muse` on macOS and Linux |

Kimi also keeps the legacy `~/.kimi/config.toml` root synchronized. Kiro maintains both the classic
`agents/emdash.json` format and the standalone `hooks/emdash.json` v1 schema so classic and `--v3`
sessions are covered. The agent details UI obtains read-only installed/pending status through the
host's `agent-config` runtime for both local and remote hosts.

## Provider API Keys

Emdash passes provider API keys through to the agent CLIs it spawns. The allowlisted agent
environment in `packages/core/src/primitives/agent-env/api/index.ts` is the single source of truth
for which variables reach a spawned agent.

[OrcaRouter](https://www.orcarouter.ai) is an OpenAI-compatible gateway that routes to models from
OpenAI, Anthropic, Google, DeepSeek, Qwen, and more through one API key (`sk-orca-…`). OpenCode
resolves `orcarouter/*` models through its models.dev catalog, so setting `ORCAROUTER_API_KEY` lets
you select an OrcaRouter model from the OpenCode model picker.

## Provider Runtime Notes

- Host dependencies are resolved by the host-scoped `HostDependencies` Wire component.
  Provider plugins declare PATH-only definitions (`binaryNames`, install guidance, and optional
  update argv). Runtimes receive only the narrow resolver contract and must not infer package
  managers, fetch latest versions, or keep a second executable cache.
- Agent list/status reads observe the demand-driven dependency snapshot; they must not force a
  full refresh. Explicit overlapping desktop refreshes share one request, and independent provider
  PATH probes run concurrently so Windows lookup latency does not accumulate across every provider.
- Install command metadata stays sudo-free and declares an elevation policy. Commands that always
  require elevation are wrapped by the host-dependency runtime, while npm-style `on-failure`
  commands first run with user privileges and may be explicitly retried with passwordless sudo
  after a permission-classified failure. Homebrew and user-local installers must remain
  `never`-elevated.
- A provider self-update command runs directly as argv against the selected PATH binary. There is no
  interpolated shell command and no uninstall/install lifecycle in provider metadata. Future managed
  sources such as Nix should add new source and selection variants without changing runtime spawn
  injection.
- Executable selection belongs to the host-dependency runtime. Auto follows the plugin's binary
  names on the host PATH; a saved path or CLI-name override resolves independently of discovery.
  The resolver accepts an optional proposed selection, so validation and startup share one
  operation and implementation. Invalid overrides block launch and
  never fall back to Auto. Settings save only after validation, and failed saves retain the previous
  selection. Existing path-selection JSON remains valid; CLI selections add a `kind: 'cli'` variant
  with a `command` field. Overrides accept executable files or PATH names; use a wrapper script for
  commands with arguments, such as `srt claude`.
- Claude uses deterministic `--session-id` values for conversation isolation.
- Static plugin model catalogs supply suggestions before a conversation starts. Keep their IDs
  compatible with the provider's ACP catalog and terminal model flag. Preserve saved IDs that are
  absent from the static suggestions; only the live ACP catalog can determine whether a chat
  selection is unsupported on that host.
- Codex ACP exposes collaboration mode separately from permission mode. The ACP runtime maps the
  provider-owned `collaboration_mode` config category to the chat composer's Default/Plan selector
  and persists that selection with the conversation; filesystem and approval controls remain in
  the existing permission-mode selector.
- Agents that cannot receive an automated initial prompt via argv or stdin declare `pty-only`
  prompt delivery. Their TUI opens without an initial prompt, and automation flows exclude them
  unless they also support ACP.
- `packages/core/src/runtimes/tui-agents/` owns hook ingestion, hook config/plugin installation, and the agent state LiveModel. `src/main/core/agent-status/` projects those runtime states into the conversation SQLite/cache state, while `src/services/notifications/` turns deliverable agent events into the persisted notification feed, batched sound delivery, and Electron OS notifications over the desktop Wire contract.
- OpenCode's TUI plugin remembers terminal events per provider session until work starts again.
  Errors remain errors and interruptions return to idle; subsequent `session.status` idle,
  `session.idle`, or execution completion events do not emit another completion notification.
- Qwen Code hooks use the documented Qwen settings schema in `$QWEN_HOME/settings.json` (falling back to `~/.qwen/settings.json`). Emdash installs command hooks for permission requests and session end/stop events while preserving unrelated user hooks.
- Antigravity CLI installs lifecycle hooks in `~/.gemini/config/plugins/emdash/` to report
  working and completion status while preserving existing user hooks.
- Muse Code installs managed hooks through `managed_hooks_path` in `settings.json`.
  `SessionStart`, `UserPromptSubmit`, and `Stop` report session, working, and completion events.
  `managed_hooks_env_vars` forwards the Emdash hook routing variables.
  Existing hooks are preserved; paths outside the config root are rejected.
- Prime Agent uses its native ACP stdio mode (`prime-agent --mode acp`). Its TUI extension reports
  session file paths, turn starts, and turn completion for resume and notification support. Emdash
  synchronizes standard stdio and HTTP MCP definitions in `~/.prime/agent/settings.json`. ACP
  sessions receive those definitions through `session/new`, and Prime exposes them to the model
  through its pre-imported `mcp` Python program.
- IBM Bob runs `bob chat` in terminal mode and its native ACP server (`bob acp`) in chat mode.
  The initial prompt follows `--` because Bob rejects a positional that looks like an option.
  Emdash never passes `--accept-license` or `--trust`; auto-trusted worktrees are recorded in
  `~/.bob/trustedFolders.json`, and MCP servers sync to `~/.bob/settings/mcp.json`.

## Multi-Instance Providers (Configured Agent Instances)

Some plugins (currently Claude) can be instantiated more than once under a different
provider id — for example, two Claude accounts. The base plugin exposes a
`createXProvider({ id, name })` factory (see `createClaudeProvider` in
`packages/plugins/src/agents/impl/claude/index.ts`) and is listed in
`agentFactories` in `packages/plugins/src/agents/registry.ts`.

A user opts in by declaring extra instances in `agents.json`, placed next to
`host-settings.json` in the host's emdash data directory — `app.getPath('userData')`
locally (e.g. `~/.config/emdash/agents.json` on Linux), or a remote workspace's own
state directory (`workspaceServerRuntimePaths().agentsFile`) for an SSH host:

```json
{
  "providers": [{ "id": "claude-work", "name": "Claude (Work)", "extends": "claude" }]
}
```

The loader, factory map, and registration logic (`loadConfiguredAgentInstances`,
`agentFactories`, `applyConfiguredAgentInstances`, `applyConfiguredAgentInstancesFromEnv`)
live in `packages/plugins/src/agents/configured-instances.ts`, exported as
`@emdash/plugins/agents/configured-instances`, so both the desktop app and
`apps/workspace-server` can use them. There is
no live reload: editing the file requires a restart, matching `host-settings.json`.
Validation is per-entry lenient — a malformed entry, an unknown `extends`, a factory that
throws, or an id collision with an already-registered provider is dropped with a logged
warning; valid entries still register.

Each Wire runtime (`acp`, `tui-agents`, `agent-config`) spawns as its own child process
with its own `pluginRegistry`, both for the desktop app (`apps/emdash-desktop/src/main/gateway/`)
and for a remote workspace (`apps/workspace-server/src/gateway/`). Whichever process owns
the config file (`startDesktopWorkers` / `createWorkspaceServerRuntimeHost`) reads and
registers it locally, then republishes the resolved instances through the
`EMDASH_CONFIGURED_AGENTS` env var — inherited by every worker it spawns — so each
worker's entry file can register the same instances into its own registry before serving
requests. A configuration declared on the desktop does not cross into a remote
workspace-server host or vice versa; each reads its own local `agents.json`.

Once registered, a configured instance is a normal provider by id: it gets its own
host-dependency detection row (Settings → Dependencies), and its own env vars / extra
args / custom CLI path through the existing per-provider agent Settings UI. No other
code needs to know the instance was user-declared rather than built in. One exception:
configured Claude instances do not report usage limits, because the `provider-usage` worker
probes with the host's ambient env rather than an instance's own Settings env and would show
the default account's usage.

## Adding Or Changing A Provider

1. add or update the plugin in `packages/plugins/src/agents/impl/` and register it in
   `packages/plugins/src/agents/registry.ts`
2. update allowlisted agent env vars in `packages/core/src/primitives/agent-env/api/index.ts` if needed
3. add or update hook/plugin installation and parsing in the provider plugin if the provider
   supports explicit events; `tui-agents` installs and hosts those hooks at runtime
4. validate PATH dependency behavior through the `HostDependencies` component and resolver contract
5. add or update tests for any non-standard behavior

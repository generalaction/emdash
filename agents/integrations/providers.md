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

Codex's `UserPromptSubmit` reports working; `PreToolUse` for `request_user_input` reports
`elicitation_dialog`; `PermissionRequest` reports `permission_prompt`; `PostToolUse` restores
working after the answer or approved tool returns; `Stop` reports completion. Claude uses the
same lifecycle with `AskUserQuestion`, and `PostToolUseFailure` also resumes after a rejected
or failed tool. Question tool-call IDs travel through the existing hook event and runtime state
so an unrelated parallel tool result cannot clear an open question. Idle reminders after an
explicit completion are ignored. Existing user hooks and Codex trust state are preserved.
Codex must have hooks
enabled and the installed definitions trusted in its hook review UI. No hook grants approval.

The project board derives Awaiting Input and Review from these existing conversation states.
A session ID alone is not completion. Attention and completion events use the existing app
notification producer, even while the board is closed; sound and OS banners respect notification
settings and focus rules. Card badges remain visible after notification acknowledgement.
Questions written only as final prose cannot be distinguished from completion without an explicit
provider event. Other providers retain their existing hook capabilities.

To smoke-test this flow, enable notifications in General settings, create a fresh Codex TUI task,
review/trust its installed hooks if prompted, and enter `/plan`. Ask: "Use request_user_input to
ask whether I prefer blue or green. Wait for my answer, then run sleep 10 and finish. Do not edit
files." While the question is open, return to Board: the card should be in Awaiting Input with a
badge and an attention notification in the app feed. Answer the question, then return to Board
during the sleep: the card should be Running. After completion it should be in Review with a badge
and a completion notification. To see an OS banner, unfocus Emdash before the event occurs.
Repeat with Claude's `AskUserQuestion` tool. Test permission prompts with auto-approve disabled;
working resumes when the tool result returns. Settings → Interface → Board by default opens Board
instead of Tasks on project entry; explicit Settings, PR, and Workspaces selections are retained.

ACP conversations project agent status from runtime session summaries. Pending permission
requests set `awaiting-input`, including requests already present on first observation.
Resolving the final request restores `working` if generation continues and the session is
not cancelling. The task and conversation indicators consume this projected status.

The ACP reducer supports passive `notification` items, not the Markdown renderer; they do not open
user turns, settle foreground work, or mark an idle session as generating. Unrecognized or literal
HTML/XML nodes remain readable message text: chat-ui renders HTML/XML nodes literally instead of
dropping them or executing markup (note that the bundled Claude adapter strips balanced transcript
marker tags such as `<task-notification>...</task-notification>` from replayed user text before
the renderer sees it).

Subagents come from the ACP subagents protocol: the bundled Claude adapter strips stored
`<task-notification>` envelopes during replay and processes live SDK `task_notification` frames as
structured lifecycle events rather than replaying XML envelopes. The shared ACP handshake declares
`clientCapabilities.subagents: {}` for every provider (a provider cannot override it). An agent
that exposes subagents then announces each one as a child session with a `subagent_update` on its
parent and sends the child's messages, thinking and tool calls on the child's own session id;
exposing them is optional, so agents that don't (Prime Agent, for one) keep reporting subagent
results in the parent chat. The bundled adapters both do:
`@agentclientprotocol/claude-agent-acp` 0.114 and `@agentclientprotocol/codex-acp` 2.12. Neither
sends a launching `Agent` tool call in the parent any more; the parent shows one
`subagent-session` row per announced child, and the child's chat opens in its own read-only tab.
Claude also sends the task a child received and the report it returned as `session_message`s;
Codex keeps the task text encrypted, so a Codex child's chat starts with its first reply. The
baseline decoder handles `subagent_update` and `session_message` for every provider, and an
`idle` state settles the child (`end_turn` completes it, any other or no stop reason fails it).
Background shells get no live or replayed status from this path (their state is only published
to AIR `asyncTasks` clients). See "Child sessions" in `agents/architecture/acp-runtime.md`.

Claude adapter 0.113 starts a session with no configured `permissions.defaultMode` in `auto`.
The Claude plugin's `newSessionDefaults` switches such a brand-new session to `default`
(Manual); a mode picked in Emdash, or any mode other than `auto` set in Claude's settings, is
kept. An explicit `permissions.defaultMode: "auto"` can't be told apart from the built-in
default, so it also starts in Manual. A saved mode the adapter no longer offers (0.113 dropped
`dontAsk`) also falls back to Manual, for new and reopened chats, instead of staying in `auto`.
It reports client MCP
servers that failed to start or need authentication as a tagged agent message
(`_meta.claudeCode.kind: 'mcpServerStatus'`), which the Claude transform turns into an MCP
startup failure, like Codex's `mcp_startup.*` tool calls.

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

Hook status, auth status, the login command and MCP reads and writes resolve against the same
env as the spawn: the desktop main process reads the provider's Settings env (and, for ACP
sessions, the project env over it) and passes it explicitly; the host merges it over the
allowlisted ambient env with `mergeAgentEnvLayers`. Auth status is cached per provider and env.
Claude's MCP config follows `CLAUDE_CONFIG_DIR`; other providers' MCP config is still read from
its home path.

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
  full refresh. Overlapping desktop refreshes share one request. A sweep queues agents first, runs
  at most four subprocesses at once, and stops after 12 s. Inconclusive lookups keep the last
  answer; interactive checks bypass the sweep queue. Observed snapshots re-probe after 60 s.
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
- Codex TUI launches include `--no-daemon` (requires a CLI that supports that flag). Recent
  shared Codex daemons inherit the first client's environment, which can drop or misattribute
  Emdash hook callbacks across conversations. A per-conversation process preserves the existing
  hook endpoint and PTY identity without changing approval or sandbox settings. See
  [upstream environment attribution issue](https://github.com/openai/codex/issues/48500).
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
- Rovo Dev runs `rovo run` in terminal mode and `rovo acp` in chat mode. A terminal conversation
  with a model passes it to `rovo run` with `--model`. MCP servers sync to
  `~/.rovo/mcp.json`, the file `rovo mcp` opens, and each new one names its `transport`.
  The key in `mcpServers` identifies the server. A nested `name` is preserved as metadata. An SSE
  server keeps `transport: "sse"` when it is saved again. A command server with no `transport`
  is stdio to Rovo, so a server without one gets none added while it stays a command or URL
  server. Chats send `rovo acp` no `mcpServers` (`agentLoadsConfig`): Rovo loads the file itself,
  so only servers reviewed in Rovo start, and `mcp.disabledMcpServers` in `~/.rovo/config.yml`
  still applies. Rovo reviews a server by its command and args, or by its URL, so a server whose
  command, args or URL is edited in Emdash stays off until it is reviewed in Rovo again.

## Adding Or Changing A Provider

1. add or update the plugin in `packages/plugins/src/agents/impl/` and register it in
   `packages/plugins/src/agents/registry.ts`
2. update allowlisted agent env vars in `packages/core/src/primitives/agent-env/api/index.ts` if needed
3. add or update hook/plugin installation and parsing in the provider plugin if the provider
   supports explicit events; `tui-agents` installs and hosts those hooks at runtime
4. validate PATH dependency behavior through the `HostDependencies` component and resolver contract
5. add or update tests for any non-standard behavior

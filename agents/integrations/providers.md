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

Claude background agents settle from the ACP subagents protocol, not from those envelopes. The
Claude plugin declares `clientCapabilities.subagents` through `IAcpBehavior.clientCapabilities`
(no other provider adds capabilities; the shared handshake fields always win). With it, the
bundled adapter (`@agentclientprotocol/claude-agent-acp` 0.93) reports each agent as a child
session: a `subagent_update` on the parent whose `sessionId` is the agent's task id (the
`agentId` of the async launch response). The Claude transform maps only terminal states: `idle`
with `end_turn` completes the agent, `idle` with any other or no stop reason fails it (a
`TaskStop`, a parent cancel, or a child the adapter finds dead after a reload). `running`,
`requires_action`, and metadata-only updates are ignored, so replay never moves a settled agent
back to running. The same updates arrive live and after `session/load`, including for
conversations stored by older adapters. Adapter 0.93 strips stored task envelopes from replay and
never sends them live, so the envelope parser above only serves other or older adapters. Without
the capability the adapter sends no settle signal for background agents at all. Background
shells get no live or replayed status from this path (their state is only published to AIR
`asyncTasks` clients). The spawning `Agent` row keeps its task description: the adapter sends it
once, so the transform remembers it per session and tool call id (the enrich hook's `scope`;
at most 512 titles, oldest dropped, and a session's titles dropped through `forgetSession` when
it is torn down) instead of relabelling the row "Agent". The core runtime ties each child to the
Agent call that launched it from the parent's first `session_message` to the child (its
`messageId` is that call's id); see "Child sessions" in `agents/architecture/acp-runtime.md`.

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

## Adding Or Changing A Provider

1. add or update the plugin in `packages/plugins/src/agents/impl/` and register it in
   `packages/plugins/src/agents/registry.ts`
2. update allowlisted agent env vars in `packages/core/src/primitives/agent-env/api/index.ts` if needed
3. add or update hook/plugin installation and parsing in the provider plugin if the provider
   supports explicit events; `tui-agents` installs and hosts those hooks at runtime
4. validate PATH dependency behavior through the `HostDependencies` component and resolver contract
5. add or update tests for any non-standard behavior

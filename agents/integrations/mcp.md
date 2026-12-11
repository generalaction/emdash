# MCP

Emdash is on both sides of MCP: it manages the MCP servers that agents connect to, and
it exposes one of its own so agents can drive Emdash tasks.

## Managing agent MCP servers

Main files:

- `packages/core/src/primitives/mcp/api/` — canonical `McpServer` schema and the
  conversions to and from the plugin registration shape
- `packages/core/src/runtimes/agent-config/node/runtime/mcp.ts` — `AgentMcpConfigManager`
  reads, merges, and writes each provider's config files under a write lock
- `apps/emdash-desktop/src/core/features/mcp/api/` — wire contract and browser client
- `apps/emdash-desktop/src/core/features/mcp/node/wire-controller.ts` — desktop controller
- `apps/emdash-desktop/src/core/features/mcp/browser/` — `McpView`, list, cards, drawer
- `apps/emdash-desktop/src/core/primitives/mcp/api/catalog.ts` — the catalog offered in the UI

Behavior:

- MCP server configs are read, adapted, merged, and written per provider ecosystem;
  provider-specific formats are handled through the plugin registration conversions
- the config lives on the host that owns the agent, so all of this goes through the
  runtime broker (`runtimes.client(host).agentConfig`) rather than local fs calls
- the MCP settings page manages installed servers and catalog entries
- Chat's MCP list reports configured servers, not inferred connection health. Codex's recognized
  synthetic startup failures are translated by its ACP enrichment hook and displayed on the
  composer MCP trigger/popover instead of opening a transcript turn. Startup errors are scoped to
  the current Session activation and are not retained as configuration. Other provider diagnostics
  and ordinary failed MCP tool invocations remain unchanged; there is no health polling.

Rules:

- do not assume all providers support the same MCP transport types
- keep canonical MCP data in shared types and adapt at the edges
- if you add provider-specific MCP behavior, update both the runtime and UI compatibility
  handling

## Emdash's own MCP server

Main files:

- `apps/emdash-desktop/src/core/features/mcp/node/server/create-mcp-server.ts` — composition
  root; returns the handle used by bootstrap and the wire controller
- `.../server/mcp-http-server.ts` — the HTTP listener, token file, and origin checks
- `.../server/register-tools.ts` — tool definitions
- `.../server/create-task-from-prompt.ts`, `resolve-from-branch.ts`, `run-task-script.ts`,
  `task-conversation.ts`, `attach-project.ts` — tool implementations and their helpers
- `.../server/self-registration.ts` — builds and heals the `emdash` entry in agent configs
  (reading and writing the config roots the Settings provider env, e.g. `CLAUDE_CONFIG_DIR`,
  points at)
- `apps/emdash-desktop/src/core/primitives/mcp/api/managed.ts` — the shape rules that
  identify the managed entry
- `apps/emdash-desktop/src/main/bootstrap/boot/phases/services.ts` and
  `phases/background.ts` — construction and startup
- `apps/emdash-desktop/src/main/bootstrap/boot/mcp-initial-conversation.ts` — the adapter
  that starts a PTY or ACP session for a task the server just created

Behavior:

- a streamable-HTTP MCP server listens on `127.0.0.1:8212/mcp`, started in the background
  phase of boot
- every request needs `Authorization: Bearer <token>`; the token is generated on first
  start and persisted `0o600` at `<userData>/mcp-token`
- requests are also rejected unless `Host` and `Origin` are loopback, guarding against
  DNS rebinding from a browser
- the default port is scanned forward a few slots if it is taken (a second Emdash, or an
  unrelated squatter); an explicit `EMDASH_MCP_PORT` is taken literally instead
- the transport runs stateless (`sessionIdGenerator: undefined`, JSON responses), so a
  fresh `McpServer` is built per request
- tools: `list_projects`, `list_tasks`, `create_task`, `rename_task`, `archive_task`,
  `delete_task`, `run_task_script`, `stop_task_script`, `send_task_message`,
  `get_task_status`
- `send_task_message` sends text to a task's agent. It picks the task's most recently
  active conversation (`lastSessionActivityAt`, else `updatedAt`) unless `conversationId`
  is given. A PTY agent gets the text as a bracketed paste, then a separate `\r` about
  100 ms later, the same two writes as the context bar's "add and send". Sends to one PTY
  conversation are queued in-process, so a second message is never pasted between the
  first one's paste and its Enter. An ACP agent gets
  `acp.sendPrompt` with the default placement, so it is queued while a turn runs. It only
  talks to a session that is already live on the host (`tuiAgents.sessions` status
  `running`, or an ACP session that is not `closed` or `suspended`) and never starts,
  resumes, or wakes one. Archived tasks are refused.
- `get_task_status` is read-only. `agentStatus` is the app's own cached value
  (`conversations.agent_status`, null read as `idle`). `latestOutput` is the end of the
  newest conversation's output: for PTY, the host's retained output log with escape
  sequences removed (redraws are not replayed, so a repainted line can show more than
  once), plus the hook-reported `lastAssistantMessage` when the provider has one; for
  ACP, the newest assistant message from the active turn, else from recent history. If
  the host cannot be reached, it still returns the task and conversations, with
  `latestOutput: null` and a `note`.
- neither tool opens a project attachment: releasing a lease the tool took itself could
  stop the very sessions it wants to reach. They reach the host through the runtime
  broker, so local and SSH workspaces work the same.
- `delete_task` takes the delete dialog's options: `deleteWorktree` (default true),
  `deleteBranch` (default false, and deliberately not the UI's `deleteBranchByDefault`
  setting, so an agent never deletes a branch nobody asked about), and
  `deleteConversations` (default true). As in the dialog, a branch is deleted only when
  the task created it (`hasDeletableBranch`) and only together with its worktree, and only
  the local branch: nothing is deleted on a remote. `deleteWorktree: false` keeps every
  artifact on disk, so it skips the gate below.
- the host deletes whichever branch the worktree has checked out (falling back to a hint
  when HEAD is detached), not the provisioned one, so `delete_task` first checks the head
  state and keeps every branch unless the worktree is on the task branch. Anything it
  cannot read (unreachable host, unknown workspace, an unreadable HEAD) also keeps the branch rather than
  gating it, because no confirmation makes deleting the wrong branch right. The head state
  is watcher-backed, so a checkout made moments before the delete is the remaining race.
- deleting the branch also gates on its own commits: a direct `git log` range count from
  the upstream tip (or, for a never-pushed branch, its source branch) to the task branch,
  rather than the mirror's `ahead`, so a commit made just before the delete is counted.
  An unreadable log is `unknown` and needs confirmation too.
- removing a worktree drops its HEAD, so commits made on a detached HEAD lose their last
  reference even when the tree is clean and the branch is kept. Whenever the worktree is
  removed, `delete_task` counts the commits the detached HEAD has that the task branch
  lacks (`detachedCommits`), and an unreadable HEAD, needing confirmation for either.
- the response reports `worktreeRemovalRequested` / `branchDeletionRequested`, not
  "deleted": host artifact removal is best effort and a failure leaves the workspace
  listed for removal from the Workspaces view.
- the approval for a loss-making delete never comes from the MCP caller: there is no
  `confirm` argument. When the gate trips, `delete_task` calls the injected
  `confirmDataLoss`, which main wires to a native Electron message box (default button
  Cancel) naming the task and the reason. Only a click in Emdash's window approves, so an
  agent holding the bearer token cannot approve its own delete. Without `confirmDataLoss`
  (tests, or any host that cannot show UI) such deletes are refused. The dialog is shown
  for the state read just before it, in the same call, and nothing on disk is touched
  until it is answered. Agents are told not to change the worktree to get past the gate,
  but nothing enforces it.
- `delete_task` treats a dirty worktree as loss-making. It asks git on the owning host rather
  than trusting the registry mirror's `dirty` flag, which is only as fresh as the last
  host scan while an agent typically writes files moments before asking to delete.
  It takes two reads, because neither is both fresh and complete:
  `git.checkout.model.state(..., 'status')` is the only exposed read that reports
  untracked files, but it is recomputed by a filesystem watcher and so can lag a
  just-written file; `getChangedFiles` with `working-vs-head` is a direct `git diff` with
  no cache in front of it, so it always reflects the current tracked-file state but never
  reports untracked files. Either read reporting work means dirty, and only agreement on
  "nothing" counts as clean. The gate fails closed: an unreadable checkout is `unknown`,
  which needs confirmation too, and an unopenable one rejects rather than returning an
  error state, so both reads sit inside a `try`.
- `create_task` honors `project.pushOnCreate` ("Auto-push on create") and reads provider
  preferences for the project's host. Terminal auto-approve uses the provider's saved
  terminal setting unless explicitly overridden. Chat UI uses native ACP options instead;
  an explicit model override needs a discovered model option id. MCP still defaults to
  terminal mode unless `chatUi: true` is supplied.
- `create_task` refuses, before creating anything, what the new-task modal would block or
  silently drop: a new branch name that already exists locally, and a prompt for a terminal
  provider whose prompt delivery is not `argv` or `stdin-pipe`
- ACP startup calls `startSession` with `mode: 'resume'`; `attach` only creates a suspended
  handle and does not start an agent
- tool errors are summarized for the caller and logged in full; internal messages
  (paths, SQL, host errors) must not reach the MCP client
- the server is headless, so it opens a project attachment itself via
  `withProjectAttachment`. A task session started under only that lease would be torn
  down when the lease is released, so `create_task` starts an agent only when the app
  already holds the project open, and otherwise returns a warning saying so.

Env vars:

- `EMDASH_MCP_SERVER=false` — do not start the listener at all
- `EMDASH_MCP_PORT` — bind a different port

### The managed catalog entry

The catalog's first entry is Emdash itself, marked `managed: true`. Managed entries have
no user-editable connection details: the drawer only asks which agents to sync to, and
the node side fills in the URL and bearer token on save (`resolveSelfServer`). On every
start, `refreshSelfServerRegistration` rewrites an existing registration whose URL or
token has drifted, but never creates one the user did not add.

Rules:

- "managed" is derived from shape, never from a renderer flag: name `emdash`, local host,
  http transport, and an empty or loopback `/mcp` URL (`isSelfServerEntry`). A user's own
  server that happens to be named `emdash` must pass through untouched.
- the entry is hidden for remote hosts, since the listener is on the desktop's loopback
  interface
- registering writes the bearer token into each selected agent's own config file
  (`~/.claude.json`, `~/.codex/config.toml`, ...), which is how MCP HTTP auth works but
  does mean the token leaves its `0o600` file. Those files are frequently synced or
  committed to dotfile repos, and loopback access plus this token is enough to create
  tasks, so treat the token as a real credential: never log it, and do not copy it
  anywhere beyond the agent configs the user chose.

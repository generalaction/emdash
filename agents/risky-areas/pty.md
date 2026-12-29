# Risky Area: PTY And Sessions

## Main Files

- `packages/core/src/services/pty/` — terminal env construction, shell resolution, spawning, and session registry
- `packages/core/src/runtimes/terminals/` — interactive terminal lifecycle and Wire component
- `packages/core/src/runtimes/scripts/` — lifecycle script execution through the shared PTY plane
- `packages/core/src/runtimes/tui-agents/` — PTY-backed agent sessions, runtime-owned hook server, hook installation, and agent state LiveModels
- `packages/core/src/runtimes/agent-config/node/runtime/auth.ts` — agent login PTYs
- `src/main/core/agent-status/` — desktop projection of runtime agent states into the conversation cache
- `src/services/notifications/` — desktop notification feed, batching, sound sink, and OS notification sink

## Core Risks

- PTY cleanup and exit handling
- resize behavior
- shell quoting and Windows command wrapping
- tmux lifecycle
- tmux capability negotiation: `PtySession` answers xterm.js DA1/DA2 queries on
  the host and consumes them before logging output. Keep replies aligned with
  the renderer's actual capabilities; never filter user input or invent support
  for protocols such as XTVERSION. Direct PTYs retain renderer negotiation.
- historical replay: answered tmux DA queries are removed before retention.
  Do not mute all snapshot replies: initial snapshots can contain outstanding
  queries from a process started before subscription. Other queries keep their
  existing renderer behavior. Let xterm own write buffering and scheduling.
- output parsing: consuming a DA query must preserve its introducer's effect on
  an interrupted escape sequence or string; test display and replies against xterm
- provider-specific resume/session behavior
- env passthrough safety

## Rules

- construct every PTY environment through `packages/core/src/services/pty/api/terminal-env.ts`
- give every POSIX PTY a UTF-8 encoding with `withUtf8Locale` (`buildTerminalEnv` applies it).
  Apply it over the inherited env, which includes the allowlisted host `LANG` that TUI agents
  and agent logins receive, and below explicit overrides. Never set `LC_ALL`: it overrides every
  other category
- keep the host/worker `process.env` separate from the captured user-shell environment; only the
  host process captures it, spawning runtimes receive a parent-owned source and resolve that source
  exactly once per spawn, never as an ambient fallback or immutable worker config
- do not weaken quoting or spawn behavior casually
- validate both direct spawn and shell-wrapped spawn cases when changing PTY startup logic
- tmux must wrap the same resolved invocation as a direct PTY, with the task's explicit
  environment (including absent and empty variables). Never rely on the shared server's
  inherited task environment or change its global environment to launch a task. Preserve
  tmux's terminal metadata.
- keep environment values out of every process's arguments, which other users can read.
  The tmux launcher carries them in its own environment and a private FIFO, so spawn with the
  `env` that `resolveLocalPtySpawn` returns. Do not use `new-session -e` or `set-environment`
  for task values: their arguments are visible too, and `-e` needs tmux 3.2 and fails beyond
  tmux's command size limit.
- killing a tmux-backed terminal waits for its starting client to attach or exit before it
  looks for the session (`TMUX_LAUNCH_TIMEOUT_MS`). The launcher creates the session in a
  subshell that ignores signals, so a session looked for earlier appears after the kill and is
  left behind. Closing the runtime does not wait and never ends a tmux session. TUI agents
  follow the same rule on delete, stop and eviction, also when the client is still being spawned.
- a terminal's tmux identity is qualified by its host and workspace path
  (`terminalSessionIdentity`), a TUI agent's is the bare `<project>:<task>:<conversation>`.
  Cleanup that must reach sessions the runtime has not started passes both to
  `killTmuxSessions`. Identities are stored on running sessions: do not change their format.
- after a restart a runtime knows no session until it is opened again, so `kill`, `stop` and
  `delete` by key end nothing of it. Every path that ends a session for good (delete a terminal,
  a conversation, a task or a project; archive a task) also ends its tmux session by identity,
  naming only the leaves it removes. Detach ends no session, also when it fails.
- the host's `deactivateWorkspace` ends every session under the workspace path, whichever task
  started it, and several tasks can share a workspace. `TaskSessionManager` asks for it only
  when no other task can still have a session there: none mounted, and none in the database
  that is neither archived nor deleted, except those whose sessions this run has ended and
  that were not opened again. A task that was not opened since the restart, or was detached,
  is not mounted and its sessions are running. So archive and terminate end every session of
  their own task themselves, ACP sessions included (`acp.terminate` by conversation): nothing
  else ends them while the workspace stays active.
- read tmux output only from a client started with `-u` (`listTmuxSessions`). In a locale that
  is not UTF-8 (`LANG=C` or none, usual over SSH and in containers) tmux replaces every tab and
  non-ASCII character it prints with `_`, so the session list loses its delimiters and its
  Unicode session names, and no session is found by identity. tmux rewrites only what it
  prints: commands that only take a target (`has-session`, `kill-session`, `set-option`,
  `rename-session`) reach Unicode session names without the flag.
- confirm renderer event flow if hook/plugin payload or agent status behavior changes
- a Git credential channel handed in with a start request belongs to the session runtime from
  the moment the request arrives, queued or not: hold it for the session that spawns with it,
  release it once nothing holds it and no start carrying it is pending, and release it when
  that session's process ends or the session is evicted
  (`SessionGitCredentialChannels`); a tmux client's exit does not end the tmux session, so a
  tmux-backed session keeps its channel until it is killed or evicted; the desktop server
  reuses a live session's channel and never evicts one to make room
- shell commands that call an Emdash loopback endpoint build curl with `loopbackCurlCommand`
  so proxies and the user's curlrc cannot reroute them and the nonce never enters argv; pass
  `windows` when the command runs under Git for Windows' sh, whose native curl cannot read the
  POSIX form's `/dev/fd/3` config
- Emdash tmux launchers start their client from a stable directory and pass the task cwd with
  `new-session -c`. tmux keeps the cwd of the first client on its shared server, so starting
  that client in a disposable worktree leaves the server with a deleted cwd after the worktree
  is removed. The pane's `-c` directory is independent of the server cwd, but older tmux
  versions can still fork a new pane with the server's deleted cwd. The launcher therefore
  drains and closes the environment FIFO before changing to the requested directory inside
  the pane. It resolves omitted and relative cwd values before changing the launcher to `/`.
  The launcher still restores the task environment after unsetting `PWD`, which lets the shell
  derive `PWD` from the pane directory without exposing helper variables.

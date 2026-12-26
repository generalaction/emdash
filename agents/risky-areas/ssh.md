# Risky Area: SSH And Shell Escaping

## Main Files

- `apps/emdash-desktop/src/core/services/ssh/node/` — physical connection generation, credentials,
  stable SSH proxy, configuration resolution, and bounded channel operations
- `apps/emdash-desktop/src/core/services/hosts/node/connection-supervisor.ts` — sole remote
  recovery owner (ADR 0008); SSH and Wire adapters must not add independent reconnect loops
- `src/main/core/fs/impl/ssh-fs.ts`
- `src/main/core/pty/ssh2-pty.ts`
- `src/main/core/terminals/impl/ssh-terminal-provider.ts`

## Rules

- treat remote shell construction as security-sensitive
- use shared escaping and validation helpers
- do not bypass path-safety or shell validation helpers
- verify how a change affects both connection setup and command execution
- Host keys are verified against OpenSSH known_hosts (`connect/known-hosts.ts`): the files
  `ssh -G` resolves for the alias, or for a manual host as typed (only its known_hosts settings
  apply; OpenSSH's defaults only when no `ssh` is installed). A first-seen host is recorded
  (`StrictHostKeyChecking=accept-new`), and refused when there is no user file to record it in;
  a changed, `@revoked`, or differently-typed key for a recorded host refuses the connection
  (nobody can approve it interactively), and an unreadable file fails closed. `ssh -G`
  prints each file list unquoted on one line with paths expanded; `splitKnownHostsFileList`
  reads it by one rule without touching the filesystem: a word that begins an absolute path
  starts a new path, any other word continues the previous one. A host key type ssh2 cannot read is never trusted. A host is looked up under
  the one name OpenSSH uses: the `HostKeyAlias` alone when set, else the host (an IP address
  canonical: IPv6 shortest and unbracketed, IPv4 as a dotted quad), written `[host]:port` for
  ports other than 22. Only A-Z is lowercased. ssh2 accepts any host key without this
  verifier, so never drop `hostVerifier` from the connect config.
- A host-key failure comes only from the verifier's recorded rejection: a server's DISCONNECT
  text (ssh2 sets a numeric `code`) is labelled as the server's and never classified as
  `host-key`, whose message tells the user what to run.
- ssh2 calls `hostVerifier` before it checks the server's signature, and again on every
  re-key. The verifier pins the first key it accepts for the connection, and a first-seen key
  is written only from the connection manager's `handshake` event (`onHandshake`), once the
  server has proven it holds the key.
- The key types on file for a host are moved to the front of ssh2's `algorithms.serverHostKey`;
  OpenSSH prefers them too. ssh2 otherwise asks for Ed25519 first, so a server recorded by its
  ECDSA or RSA key would present a key that is not on file and be refused. Keep that ordering
  when touching `algorithms`.
- The refusal message for a changed key ends with an `ssh-keygen -f <file> -R <name>` command
  the user pastes into a terminal. Build it with the shared `quoteArg` helper. On Windows, where
  cmd.exe keeps single quotes as part of the value, use double quotes when
  `canDoubleQuoteInWindowsShells` accepts every value, and `quoteArg` for PowerShell otherwise.
- Fence callbacks and late resources by physical generation; preserve logical client identity
  across outages, but never across destination identity edits.
- Do not automatically restart a healthy-but-unresponsive workspace daemon to repair transport;
  sessions and other desktop clients may still depend on it.
- Test and Save share credential-draft resolution. Blank secrets can retain stored credentials
  only for an unchanged destination/account/authentication method (and unchanged key selection
  for passphrases). Changing identity must not silently carry an old secret forward.
- Enable TCP_NODELAY on every physical ssh2 client immediately after `connect()` assigns its
  socket, before waiting for authentication/ready. ProxyJump and ProxyCommand use child-stdio
  Duplex streams without `setNoDelay`; ssh2 safely skips these, so this does not configure
  the proxy child's TCP sockets.
- Direct (non-proxy) connections open their TCP socket in the connection manager with
  `transport/direct-tcp.ts` and hand ssh2 the connected socket; do not give ssh2 a bare
  `host` to connect itself. Node's default address selection aborts each address but the last
  after 250 ms, which fails dual-stack names on links slower than that (#3467). The connector
  races addresses RFC 8305-style instead: it never aborts an earlier attempt, and the manager's
  ready timeout bounds the whole connect. `AddressFamily` maps to ssh2's
  `forceIPv4`/`forceIPv6`, which the connector reads.
- An edit test loads the saved identity in the main process, tests the draft on a separate
  ephemeral connection, and never writes secrets or disconnects the saved connection.
  Stored secrets remain wrapped until SSH connect-config assembly; never send them to the UI.
- Connection saves prepare encrypted credential records before a synchronous SQLite transaction,
  then atomically commit the row, secrets, and identity bindings. Reject a stale row or secret
  snapshot rather than overwriting a concurrent save; never await inside the transaction.
- Credential bindings use the effective destination and, for passphrases, the selected key path
  and content fingerprint. Resolve aliases before credential reuse, including normal reconnects.
  Legacy passwords may be retained for a verified unchanged destination; legacy passphrases
  lack a verifiable key binding and require re-entry once. Keep bindings with the encrypted secret
  so readers cannot mix a credential with another generation's identity.
- An unchanged key with an unbound legacy passphrase must request re-entry before Save, Test,
  or reconnect. A rejected save preserves both the row and secret; never interpret an
  unverified legacy passphrase as absent and silently delete it during a name-only edit.
- Local proxy children (ProxyJump `ssh -W`, ProxyCommand) and `ssh -G` run with `windowsHide`
  and piped stdio, so nobody can answer their prompts. ProxyJump passes `BatchMode=yes`, but
  OpenSSH does not forward it to earlier `-J` hops, and a ProxyCommand can prompt. On Windows such
  a prompt waits on a hidden console until the connect timeout, so proxy cleanup must kill the
  whole process tree there (signals end only `cmd.exe` or the outer `ssh.exe`).
- Expand user-relative SSH key paths with the OS home-directory helper, not HOME alone;
  Windows environments may provide USERPROFILE without HOME.
- `ssh2` is patched (`patches/ssh2@<version>.patch` via `pnpm.patchedDependencies`) to keep
  OpenSSH certificates from the agent and to spawn its Windows agent helpers (`pagent.exe`,
  `cygpath`) with `windowsHide`. When bumping `ssh2`, regenerate the patch, dropping only the
  parts upstream has released (certificates: mscdex/ssh2#1495), and keep
  `ssh-agent-certificate.test.ts` and `ssh-agent-windows-helpers.test.ts` passing.

/**
 * Which curl a loopback command's POSIX shell runs: a POSIX curl, or the native Windows
 * curl that Git for Windows' MSYS sh starts.
 */
export type LoopbackCurlPlatform = 'posix' | 'windows';

/**
 * A POSIX shell command that runs `curl <args>` against an Emdash loopback endpoint,
 * such as the Git credential helper's or the agent hooks', authenticated by the nonce in
 * the environment variable `nonceVar`.
 *
 * - The `X-Emdash-Token` header never enters a process's argv, which other local users
 *   can read (`/proc/<pid>/cmdline`): a shell builtin writes it into curl's config on
 *   fd 3, and curl's stdin stays the caller's, e.g. the request body for `@-`. The
 *   inner subshell keeps curl's stdin redirected once; zsh would otherwise merge the
 *   pipe into it (MULTIOS).
 * - mksh has no `printf` builtin, only `print`. `PATH=/dev/null`, confined to that side
 *   of the pipeline, keeps every shell from running an external program of either name,
 *   and `unset -f` drops functions that could wrap one. Without a builtin, no header is
 *   sent and the endpoint rejects the request.
 * - ksh93 connects pipelines with socketpairs, and Linux cannot open a socket through
 *   `/dev/fd/3`. When the config arrives on a socket, `cat` moves it to a real pipe with
 *   a process substitution, which `eval` hides from shells that cannot parse one. The
 *   subshell confines that `exec`: ksh93 can leak it from a group into the caller's
 *   stdin, along with the nonce.
 * - On `windows` the shell is Git for Windows' MSYS sh, but curl is a native Windows
 *   program: it inherits no fds beyond stdio and cannot open `/dev/fd/3`. curl imports
 *   the nonce from the environment itself instead (`--variable`, curl 8.3+, which Git
 *   for Windows bundles), so the header still never enters argv. `--noproxy` names the
 *   loopback host rather than `*`, which a native program's runtime may glob.
 * - The command contains no single quotes, so it survives as one GIT_CONFIG_PARAMETERS
 *   value without escaping.
 * - `-q`, which only works as curl's first argument, skips the user's curlrc, and
 *   `--noproxy` ignores proxy variables, so neither can send the request and its nonce
 *   elsewhere or reshape the response.
 *
 * `args` must target `127.0.0.1` and must not use fds 3 or 4.
 */
export function loopbackCurlCommand(
  nonceVar: string,
  args: string,
  platform: LoopbackCurlPlatform
): string {
  if (platform === 'windows') {
    return (
      `curl -q --noproxy 127.0.0.1 --variable %${nonceVar} ` +
      `--expand-header "X-Emdash-Token: {{${nonceVar}}}" ${args}`
    );
  }
  return (
    `{ { PATH=/dev/null; unset -f printf print || :; ` +
    `printf "header = \\"X-Emdash-Token: %s\\"\\n" "$${nonceVar}" || ` +
    `print -r -- "header = \\"X-Emdash-Token: $${nonceVar}\\""; } 2>/dev/null | ` +
    `( [ -S /dev/fd/0 ] && eval "exec < <(cat)"; ` +
    `curl -q --noproxy "*" -K /dev/fd/3 ${args} 3<&0 0<&4 4<&- ); } 4<&0`
  );
}

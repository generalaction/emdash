import { Buffer } from 'node:buffer';
import { loopbackCurlCommand, quoteArg, quotePowerShellString } from '#primitives/exec/api';

export type HookCommandOptions = {
  platform?: NodeJS.Platform;
  stdoutJson?: Record<string, unknown>;
};

export const EMDASH_MARKER = 'EMDASH_HOOK_PORT';
export const EMDASH_HOOK_CONFIG_VERSION = 1;
export const EMDASH_HOOK_VERSION_MARKER = `EMDASH_HOOK_CONFIG_VERSION=${EMDASH_HOOK_CONFIG_VERSION}`;
/**
 * How long a hook waits for the hook server. Agents block on their hooks, and the server may hang,
 * or another process may have taken over its port and never answer.
 */
export const EMDASH_HOOK_TIMEOUT_SECONDS = 2;
export const EMDASH_HOOK_POSIX_GUARD =
  'if [ -z "${EMDASH_HOOK_PORT:-}" ] || [ -z "${EMDASH_HOOK_NONCE:-}" ] || [ -z "${EMDASH_PTY_ID:-}" ]; then exit 0; fi';

const WINDOWS_ENCODED_COMMAND = /-EncodedCommand ([A-Za-z0-9+/]+={0,2})/g;

/**
 * Whether serialized hook config carries the Emdash marker, either in plain text (POSIX and
 * legacy Windows commands) or inside a Windows encoded command, whose script is opaque base64.
 */
function hasEmdashMarker(serialized: string): boolean {
  if (serialized.includes(EMDASH_MARKER)) return true;
  return [...serialized.matchAll(WINDOWS_ENCODED_COMMAND)].some(([, encoded]) =>
    Buffer.from(encoded, 'base64').toString('utf16le').includes(EMDASH_MARKER)
  );
}

/** Filter out emdash-managed entries from a hook array. */
export function filterUserHooks<T>(entries: T[]): T[] {
  return entries.filter((entry) => !hasEmdashMarker(JSON.stringify(entry)));
}

type HookPostPayload = 'stdin' | { json: Record<string, string> };

function makePosixHookPostCommand(eventType: string, payload: HookPostPayload): string {
  const payloadPart =
    payload === 'stdin' ? '-d @- ' : `--data-binary '${JSON.stringify(payload.json)}' `;
  return (
    `${EMDASH_HOOK_VERSION_MARKER}; ${EMDASH_HOOK_POSIX_GUARD}; ` +
    `${makePosixHookCurl(eventType, payloadPart)} || true`
  );
}

/**
 * The hook POST itself, for a payload given as curl data arguments; the nonce stays off
 * argv (see {@link loopbackCurlCommand}). The response body is discarded because agents can read
 * a hook's stdout as instructions.
 */
export function makePosixHookCurl(eventType: string, payloadArgs: string): string {
  return loopbackCurlCommand(
    'EMDASH_HOOK_NONCE',
    '-sf -o /dev/null ' +
      `--connect-timeout ${EMDASH_HOOK_TIMEOUT_SECONDS} --max-time ${EMDASH_HOOK_TIMEOUT_SECONDS} ` +
      '-X POST ' +
      '-H "Content-Type: application/json" ' +
      '-H "X-Emdash-Pty-Id: $EMDASH_PTY_ID" ' +
      `-H "X-Emdash-Event-Type: ${eventType}" ` +
      payloadArgs +
      '"http://127.0.0.1:$EMDASH_HOOK_PORT/hook"',
    'posix'
  );
}

/**
 * Windows PowerShell's `[Console]::In` and `[Console]::Out` use the console's OEM code page, but
 * agents write and read UTF-8. So stdin is forwarded as raw bytes, and stdout gets a UTF-8 writer
 * (a `StreamWriter` emits no BOM by default). Neither uses a cmdlet such as `New-Object`: loading its
 * module writes progress records to stderr.
 */
function makeWindowsHookPostCommand(
  eventType: string,
  payload: HookPostPayload,
  stdoutJson?: Record<string, unknown>
): string {
  const script =
    payload === 'stdin'
      ? makeWindowsHookBodyPostScript(
          eventType,
          '$payload = [IO.MemoryStream]::new(); ' +
            '[Console]::OpenStandardInput().CopyTo($payload); ' +
            '$body = $payload.ToArray()'
        )
      : makeWindowsHookPostScript(eventType, quotePowerShellString(JSON.stringify(payload.json)));
  return makeWindowsPowerShellHookCommand(
    stdoutJson === undefined
      ? script
      : '$stdout = [IO.StreamWriter]::new([Console]::OpenStandardOutput()); ' +
          '$stdout.AutoFlush = $true; [Console]::SetOut($stdout); ' +
          `try { ${script} } finally { [Console]::Out.WriteLine(${quotePowerShellString(JSON.stringify(stdoutJson))}) }`
  );
}

/**
 * The PowerShell script that posts a hook event, for a payload given as a PowerShell expression
 * whose string value is sent as UTF-8.
 */
export function makeWindowsHookPostScript(eventType: string, payloadExpression: string): string {
  return makeWindowsHookBodyPostScript(
    eventType,
    `$payload = ${payloadExpression}; $body = [Text.Encoding]::UTF8.GetBytes($payload)`
  );
}

/**
 * Posts the bytes that the `setBody` statements leave in `$body`.
 *
 * Not `Invoke-WebRequest`: it always downloads the response body, which its `-TimeoutSec` does not
 * bound in Windows PowerShell 5.1. This request's timeout covers everything up to the response
 * headers, and the body is never read.
 */
function makeWindowsHookBodyPostScript(eventType: string, setBody: string): string {
  const post = [
    "$request = [Net.WebRequest]::Create('http://127.0.0.1:' + $env:EMDASH_HOOK_PORT + '/hook')",
    "$request.Method = 'POST'",
    `$request.Timeout = ${EMDASH_HOOK_TIMEOUT_SECONDS * 1000}`,
    "$request.ContentType = 'application/json'",
    "$request.Headers.Add('X-Emdash-Token', $env:EMDASH_HOOK_NONCE)",
    "$request.Headers.Add('X-Emdash-Pty-Id', $env:EMDASH_PTY_ID)",
    `$request.Headers.Add('X-Emdash-Event-Type', ${quotePowerShellString(eventType)})`,
    '$stream = $request.GetRequestStream()',
    '$stream.Write($body, 0, $body.Length)',
    '$stream.Close()',
    '$null = $request.GetResponse()',
  ].join('; ');
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    'if (-not $env:EMDASH_HOOK_PORT -or -not $env:EMDASH_HOOK_NONCE -or -not $env:EMDASH_PTY_ID) { exit 0 }',
    setBody,
    `try { ${post} } catch { exit 0 }`,
  ].join('; ');
}

/**
 * Agents hand a hook command to whichever shell they use on Windows: Git Bash, cmd.exe or
 * PowerShell. A lone `powershell.exe` call whose arguments are `-` switches and base64 means
 * the same in all three, and its stdin (the hook payload) reaches the script untouched.
 *
 * Nothing may wrap it: Git Bash rewrites `/`-style switches into drive paths, so a
 * `cmd.exe /d /c` wrapper loses `/c`, starts interactively and runs the payload as commands.
 * Redirects and quotes are parsed differently by each outer shell, too. The markers ride in a
 * leading comment instead, where {@link filterUserHooks} decodes them; it also keeps the base64
 * from starting with `/`.
 */
export function makeWindowsPowerShellHookCommand(script: string): string {
  const markedScript = `# ${EMDASH_HOOK_VERSION_MARKER} ${EMDASH_MARKER}\n${script}`;
  const encoded = Buffer.from(markedScript, 'utf16le').toString('base64');
  return `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
}

/** Post an event with an arbitrary payload, platform-aware. */
export function makeHookPostCommand(
  eventType: string,
  payload: HookPostPayload,
  opts: HookCommandOptions
): string {
  if ((opts.platform ?? process.platform) === 'win32') {
    return makeWindowsHookPostCommand(eventType, payload, opts.stdoutJson);
  }
  const command = makePosixHookPostCommand(eventType, payload);
  return opts.stdoutJson === undefined
    ? command
    : `( ${command} ) >/dev/null; printf '%s\\n' ${quoteArg(JSON.stringify(opts.stdoutJson), 'posix')}`;
}

/**
 * Standard stdin-piped hook command.
 * The agent pipes the event JSON body through stdin.
 */
export function makeStdinHookCommand(eventType: string, opts: HookCommandOptions = {}): string {
  return makeHookPostCommand(eventType, 'stdin', opts);
}

/**
 * Fixed-body notification hook command.
 * Sends a JSON body with a `notification_type` key (used by Codex-style events).
 */
export function makeNotificationHookCommand(
  notificationType: 'idle_prompt' | 'permission_prompt',
  opts: HookCommandOptions = {}
): string {
  return makeHookPostCommand(
    'notification',
    { json: { notification_type: notificationType } },
    opts
  );
}

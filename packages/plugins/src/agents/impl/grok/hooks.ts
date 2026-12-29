import type { CanonicalHookEvent } from '@emdash/core/services/agent-plugins/api/plugins';
import {
  EMDASH_HOOK_POSIX_GUARD,
  EMDASH_HOOK_VERSION_MARKER,
  buildNestedJsonHookConfig,
  configRoots,
  defaultHookEventParser,
  homeConfigRoot,
  makePosixHookCurl,
  makeWindowsHookPostScript,
  makeWindowsPowerShellHookCommand,
  makeStdinHookCommand,
} from '@emdash/core/services/agent-plugins/api/plugins/helpers';

export const GROK_HOOKS_PATH = 'hooks/emdash.json';

/**
 * The session payload as a PowerShell expression. Not `ConvertTo-Json`: loading a cmdlet's module
 * writes progress records to stderr.
 */
const WINDOWS_SESSION_PAYLOAD =
  `'{"session_id":"' + ` +
  `[regex]::Replace([string]$env:GROK_SESSION_ID, '[\\x00-\\x1f"\\\\]', ` +
  `{ param($match) '\\u{0:x4}' -f [int][char]$match.Value }) + '"}'`;

/** The session id with `\` and `"` escaped for a JSON string, as a POSIX shell substitution. */
const POSIX_SESSION_ID_JSON = `$(printf %s "$GROK_SESSION_ID" | sed 's/[\\"]/\\\\&/g')`;

function makeGrokSessionStartCommand(): string {
  if (process.platform === 'win32') {
    return makeWindowsPowerShellHookCommand(
      makeWindowsHookPostScript('session', WINDOWS_SESSION_PAYLOAD)
    );
  }
  const payloadArgs = `--data-binary '{"session_id":"'"${POSIX_SESSION_ID_JSON}"'"}' `;
  return (
    `${EMDASH_HOOK_VERSION_MARKER}; ${EMDASH_HOOK_POSIX_GUARD}; ` +
    `${makePosixHookCurl('session', payloadArgs)} || true`
  );
}

const hookEntries = () => [
  { hookKey: 'SessionStart', command: makeGrokSessionStartCommand() },
  { hookKey: 'UserPromptSubmit', command: makeStdinHookCommand('start') },
  { hookKey: 'PreToolUse', command: makeStdinHookCommand('start') },
  { hookKey: 'PostToolUse', command: makeStdinHookCommand('start') },
  { hookKey: 'PostToolUseFailure', command: makeStdinHookCommand('start') },
  { hookKey: 'Notification', command: makeStdinHookCommand('notification') },
  { hookKey: 'Stop', command: makeStdinHookCommand('stop') },
  { hookKey: 'StopFailure', command: makeStdinHookCommand('stop') },
  { hookKey: 'SessionEnd', command: makeStdinHookCommand('stop') },
];

/**
 * Grok sends Notification events without a notification_type field.
 * All Grok notifications are permission-style prompts.
 */
function parseGrokHookEvent(eventType: string, body: Record<string, unknown>): CanonicalHookEvent {
  if (eventType === 'notification') {
    return {
      kind: 'status',
      type: 'notification',
      notificationType: 'permission_prompt',
      message: typeof body.message === 'string' ? body.message : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
    };
  }
  return defaultHookEventParser(eventType, body);
}

export function buildGrokHookConfig() {
  return {
    ...buildNestedJsonHookConfig(GROK_HOOKS_PATH, hookEntries()),
    resolveConfigRoots: configRoots(homeConfigRoot('.grok')),
    parseHookEvent: parseGrokHookEvent,
  };
}

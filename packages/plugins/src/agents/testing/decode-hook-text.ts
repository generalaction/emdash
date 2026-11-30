import { Buffer } from 'node:buffer';

const WINDOWS_ENCODED_COMMAND = /-EncodedCommand ([A-Za-z0-9+/]+={0,2})/g;

/**
 * Serialized hook config with the PowerShell script of every Windows `-EncodedCommand` hook
 * appended in plain text. Windows hook commands carry their script as base64, so markers such as
 * `EMDASH_HOOK_NONCE` are only visible after decoding. POSIX hook commands have no encoded
 * commands, so there the input comes back unchanged.
 */
export function withDecodedHookScripts(serialized: string): string {
  const scripts = [...serialized.matchAll(WINDOWS_ENCODED_COMMAND)].map(([, encoded]) =>
    Buffer.from(encoded, 'base64').toString('utf16le')
  );
  return scripts.length === 0 ? serialized : `${serialized}\n${scripts.join('\n')}`;
}

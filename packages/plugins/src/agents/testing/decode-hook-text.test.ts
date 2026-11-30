import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { withDecodedHookScripts } from './decode-hook-text';

function encode(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

describe('withDecodedHookScripts', () => {
  it('returns POSIX hook text unchanged', () => {
    const text = JSON.stringify({ command: 'sh -c "printf ok" 2>/dev/null' });
    expect(withDecodedHookScripts(text)).toBe(text);
  });

  it('appends every decoded -EncodedCommand script after the original text', () => {
    const text = JSON.stringify({
      a: `powershell.exe -NoProfile -EncodedCommand ${encode('$env:EMDASH_HOOK_NONCE')}`,
      b: `powershell.exe -NoProfile -EncodedCommand ${encode('Write-Output done')}`,
    });
    expect(withDecodedHookScripts(text)).toBe(`${text}\n$env:EMDASH_HOOK_NONCE\nWrite-Output done`);
  });
});

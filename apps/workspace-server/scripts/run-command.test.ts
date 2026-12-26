import { describe, expect, it } from 'vitest';
import { runCommandOutput } from './run-command';

describe('runCommandOutput', () => {
  it('returns stdout and rejects a failed command with its exit code and stderr', async () => {
    await expect(runCommandOutput(process.execPath, ['-e', "console.log('out')"])).resolves.toBe(
      'out\n'
    );
    await expect(
      runCommandOutput(process.execPath, ['-e', "console.error('broken'); process.exit(3)"])
    ).rejects.toThrow(/exited with code 3: broken$/);
  });
});

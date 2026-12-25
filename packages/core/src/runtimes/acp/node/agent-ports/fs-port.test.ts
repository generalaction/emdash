import { describe, expect, it } from 'vitest';
import type { AcpFs } from '#runtimes/acp/api/transport';
import { FsPort } from './fs-port';

describe('FsPort.readTextFile', () => {
  it('applies a 1-based line and limit', async () => {
    const fs: AcpFs = {
      readFile: async () => 'a\nb\nc\nd',
      writeFile: async () => {},
      mkdir: async () => {},
    };

    await expect(
      new FsPort({ fs }).readTextFile({ path: '/tmp/file', line: 2, limit: 2 })
    ).resolves.toEqual({ content: 'b\nc' });
  });
});

import { createMemoryFs } from '../../testing/memory-fs';
import { describe, expect, it } from 'vitest';
import { provider } from './index';

describe('Copilot trust behavior', () => {
  it('adds trusted folders while preserving existing entries', async () => {
    const fs = createMemoryFs({
      '.copilot/config.json': JSON.stringify({ trustedFolders: ['/already/trusted'] }),
    });

    await provider.behavior.trust!.trustWorkspace(fs, { workspacePath: '/tmp/worktree' });

    expect(fs.writes).toHaveLength(1);
    expect(fs.writes[0].path).toBe('.copilot/config.json');
    expect(JSON.parse(fs.writes[0].content).trustedFolders).toEqual([
      '/already/trusted',
      '/tmp/worktree',
    ]);
  });

  it('does not rewrite when the folder is already trusted', async () => {
    const fs = createMemoryFs({
      '.copilot/config.json': JSON.stringify({ trustedFolders: ['/tmp/worktree'] }),
    });

    await provider.behavior.trust!.trustWorkspace(fs, { workspacePath: '/tmp/worktree' });

    expect(fs.writes).toHaveLength(0);
  });
});

import { createMemoryFs } from '../../testing/memory-fs';
import { describe, expect, it } from 'vitest';
import { provider } from './index';

describe('Cursor trust behavior', () => {
  it('writes the Cursor workspace trust marker using the CLI slug derivation', async () => {
    const fs = createMemoryFs();

    await provider.behavior.trust!.trustWorkspace(fs, {
      workspacePath: '/Users/janburzinski/emdash/worktrees/emdash-official/tough-falcons-notice',
    });

    expect(fs.writes).toHaveLength(1);
    expect(fs.writes[0].path).toBe(
      '.cursor/projects/Users-janburzinski-emdash-worktrees-emdash-official-tough-falcons-notice/.workspace-trusted'
    );
    expect(JSON.parse(fs.writes[0].content)).toEqual({
      trustedAt: expect.any(String),
      workspacePath: '/Users/janburzinski/emdash/worktrees/emdash-official/tough-falcons-notice',
      trustMethod: 'emdash-auto-trust',
    });
  });

  it('does not rewrite the marker when it already exists', async () => {
    const markerPath = '.cursor/projects/tmp-worktree/.workspace-trusted';
    const fs = createMemoryFs({ [markerPath]: 'existing' });

    await provider.behavior.trust!.trustWorkspace(fs, { workspacePath: '/tmp/worktree' });

    expect(fs.writes).toHaveLength(0);
  });
});

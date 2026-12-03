// Guards e21c1faeb4 (#1175): when `~/.claude.json` stores `projects` as an array, auto-trust
// must replace it with an object keyed by path instead of merging into the array.
import type { PluginFs } from '@emdash/core/services/agent-plugins/api/plugins';
import { describe, expect, it } from 'vitest';
import { provider } from './index';

function createMemoryFs(
  initial: Record<string, string>
): PluginFs & { files: Map<string, string> } {
  const files = new Map(Object.entries(initial));
  return {
    files,
    read: async (path) => files.get(path) ?? null,
    write: async (path, content) => {
      files.set(path, content);
    },
    delete: async (path) => {
      files.delete(path);
    },
    exists: async (path) => files.has(path),
    list: async () => [],
  };
}

describe('Claude trust behavior with a non-object projects field', () => {
  it('replaces an array `projects` with an object holding only the trusted workspace', async () => {
    const fs = createMemoryFs({
      '.claude.json': JSON.stringify({ theme: 'dark', projects: ['/stale/a', '/stale/b'] }),
    });

    await provider.behavior.trust!.trustWorkspace(fs, { workspacePath: '/tmp/worktree' });

    expect(JSON.parse(fs.files.get('.claude.json')!)).toEqual({
      theme: 'dark',
      projects: {
        '/tmp/worktree': { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true },
      },
    });
  });
});

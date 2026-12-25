import { createMemoryFs } from '../../testing/memory-fs';
import { describe, expect, it } from 'vitest';
import { provider } from './index';

describe('pi plugin hooks', () => {
  it('resolves the Pi agent directory and honors PI_CODING_AGENT_DIR', () => {
    const resolveConfigRoot = provider.behavior.plugins?.resolveConfigRoot;
    expect(resolveConfigRoot).toBeDefined();

    expect(resolveConfigRoot?.({ env: {}, homeDir: '/home/ada', platform: 'linux' })).toBe(
      '/home/ada/.pi/agent'
    );
    expect(
      resolveConfigRoot?.({
        env: { PI_CODING_AGENT_DIR: '/configs/pi-agent' },
        homeDir: '/home/ada',
        platform: 'linux',
      })
    ).toBe('/configs/pi-agent');
  });

  it('installs a session hook that can report the active Pi session file', async () => {
    const fs = createMemoryFs();

    const written = await provider.behavior.plugins?.installPlugin(fs, { kind: 'global' });

    expect(written).toEqual(['extensions/emdash-hook.ts']);
    const content = await fs.read('extensions/emdash-hook.ts');
    expect(content).toContain("eventType: 'stop' | 'error' | 'notification' | 'session'");
    expect(content).toContain("pi.on('session_start'");
    expect(content).toContain('ctx.sessionManager.getSessionFile()');
    expect(content).toContain("notifyEmdash('session'");
  });
});

import { describe, expect, it } from 'vitest';
import { pluginRegistry } from '../../registry';
import { enrichCodexUpdate } from './acp-enrich';

describe('codex acp behavior', () => {
  const codex = () => pluginRegistry.get('codex')!;
  const acpBehavior = () => codex().behavior.acp!;

  it('registers startup diagnostic enrichment only for Codex', () => {
    expect(acpBehavior().enrich).toBe(enrichCodexUpdate);
    expect(pluginRegistry.get('claude')!.behavior.acp!.enrich).not.toBe(enrichCodexUpdate);
  });

  it('recognizes the captured missing-rollout error only for the requested session', () => {
    const missing = {
      code: -32603,
      message: 'Internal error',
      data: { details: 'no rollout found for thread id saved' },
    };
    expect(acpBehavior().isSessionNotFound?.(missing, 'saved')).toBe(true);
    expect(acpBehavior().isSessionNotFound?.(missing, 'another-session')).toBe(false);
    expect(
      acpBehavior().isSessionNotFound?.(
        { ...missing, data: { details: 'permission denied' } },
        'saved'
      )
    ).toBe(false);
    expect(
      acpBehavior().isSessionNotFound?.({ code: -32603, message: 'Internal error' }, 'saved')
    ).toBe(false);
  });

  describe('buildSpawn', () => {
    const spawnCtx = { cwd: '/home/user/worktrees/task-1', env: {}, cli: '/usr/local/bin/codex' };

    it('passes CODEX_PATH from ctx.cli', () => {
      const result = acpBehavior().buildSpawn(spawnCtx);
      expect(result.env?.CODEX_PATH).toBe('/usr/local/bin/codex');
    });

    it('sets ELECTRON_RUN_AS_NODE=1', () => {
      const result = acpBehavior().buildSpawn({ ...spawnCtx, cli: '/x/codex' });
      expect(result.env?.ELECTRON_RUN_AS_NODE).toBe('1');
    });

    it('uses process.execPath as command', () => {
      const result = acpBehavior().buildSpawn(spawnCtx);
      expect(result.command).toBe(process.execPath);
    });

    it('provides a non-empty args array pointing at the adapter entry', () => {
      const result = acpBehavior().buildSpawn(spawnCtx);
      expect(result.args.length).toBeGreaterThan(0);
      expect(result.args[0]).toContain('codex-acp');
    });
  });
});

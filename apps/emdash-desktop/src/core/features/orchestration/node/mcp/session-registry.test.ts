import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { describe, expect, it } from 'vitest';
import type { McpSessionScope } from '../../api/node/mcp-server';
import { hashBearerToken, McpSessionRegistry } from './session-registry';

function makeScope(overrides: Partial<McpSessionScope> = {}): McpSessionScope {
  return {
    hostRef: LOCAL_HOST_REF,
    projectId: 'proj-1',
    taskId: 'task-1',
    conversationId: 'conv-1',
    providerId: 'claude',
    workspaceId: 'ws-1',
    workspacePath: '/tmp/worktree',
    ...overrides,
  };
}

describe('McpSessionRegistry', () => {
  it('issues base64url bearer tokens indexed by SHA-256 hash and resolves on matching host', () => {
    const now = 1_000;
    const registry = new McpSessionRegistry({ clock: () => now });
    const issued = registry.issue(makeScope());

    expect(issued.token.length).toBeGreaterThanOrEqual(40);
    expect(registry.size).toBe(1);

    const resolved = registry.resolve(issued.token, LOCAL_HOST_REF);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error('expected ok');
    expect(resolved.entry.credentialId).toBe(issued.credentialId);
    expect(resolved.entry.tokenHash).toBe(hashBearerToken(issued.token));
    expect(resolved.entry.scope.conversationId).toBe('conv-1');
    expect(resolved.entry.scope.depth).toBe(0);
  });

  it('rejects tokens presented from a different host (host-pinning)', () => {
    const registry = new McpSessionRegistry();
    const localIssued = registry.issue(makeScope({ hostRef: LOCAL_HOST_REF }));
    const remoteHost = hostRef('remote', 'ssh-prod');
    const remoteIssued = registry.issue(
      makeScope({ conversationId: 'conv-2', hostRef: remoteHost })
    );

    expect(registry.resolve(localIssued.token, remoteHost)).toEqual({
      ok: false,
      reason: 'host_mismatch',
    });
    expect(registry.resolve(remoteIssued.token, LOCAL_HOST_REF)).toEqual({
      ok: false,
      reason: 'host_mismatch',
    });
    expect(registry.resolve(remoteIssued.token, remoteHost).ok).toBe(true);
  });

  it('enforces idle expiry and refreshes expiry on touchConversation', () => {
    let now = 10_000;
    const registry = new McpSessionRegistry({ idleTtlMs: 5_000, clock: () => now });
    const issued = registry.issue(makeScope());

    now += 4_000;
    registry.touchConversation('conv-1');

    now += 4_000;
    expect(registry.resolve(issued.token, LOCAL_HOST_REF).ok).toBe(true);

    now += 5_001;
    expect(registry.resolve(issued.token, LOCAL_HOST_REF)).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(registry.size).toBe(0);
  });

  it('revokes all credentials for a conversation and on revokeAll', () => {
    const registry = new McpSessionRegistry();
    const first = registry.issue(makeScope({ conversationId: 'conv-1' }));
    const second = registry.issue(makeScope({ conversationId: 'conv-1' }));
    const other = registry.issue(makeScope({ conversationId: 'conv-2' }));

    expect(registry.revokeByConversation('conv-1')).toBe(2);
    expect(registry.resolve(first.token, LOCAL_HOST_REF)).toEqual({
      ok: false,
      reason: 'unknown',
    });
    expect(registry.resolve(second.token, LOCAL_HOST_REF)).toEqual({
      ok: false,
      reason: 'unknown',
    });
    expect(registry.resolve(other.token, LOCAL_HOST_REF).ok).toBe(true);

    registry.revokeAll();
    expect(registry.size).toBe(0);
    expect(registry.resolve(other.token, LOCAL_HOST_REF)).toEqual({
      ok: false,
      reason: 'unknown',
    });
  });
});

import crypto from 'node:crypto';
import { formatHostRef, type HostRef } from '@emdash/core/primitives/host/api';
import type { McpSessionScope } from '../../api/node/mcp-server';

export const DEFAULT_MCP_CREDENTIAL_IDLE_TTL_MS = 24 * 60 * 60 * 1000;

export type McpCredentialEntry = {
  readonly credentialId: string;
  readonly tokenHash: string;
  readonly scope: McpSessionScope;
  readonly createdAt: number;
  lastUsedAt: number;
};

export type IssuedMcpCredential = Readonly<{
  credentialId: string;
  token: string;
  scope: McpSessionScope;
}>;

export type ResolveMcpCredentialResult =
  | { readonly ok: true; readonly entry: McpCredentialEntry }
  | { readonly ok: false; readonly reason: 'unknown' | 'expired' | 'host_mismatch' };

export type McpSessionRegistryOptions = Readonly<{
  idleTtlMs?: number;
  clock?: () => number;
}>;

/**
 * In-memory registry for per-ACP-session bearer credentials.
 *
 * Raw tokens are returned once at issue time and indexed solely by their SHA-256 hex digest.
 * Each credential is pinned to the host it was issued for so a token minted for one host
 * cannot be replayed over another host's transport.
 */
export class McpSessionRegistry {
  private readonly idleTtlMs: number;
  private readonly clock: () => number;
  private readonly byTokenHash = new Map<string, McpCredentialEntry>();
  private readonly byCredentialId = new Map<string, McpCredentialEntry>();
  private readonly byConversationId = new Map<string, Set<string>>();

  constructor(options: McpSessionRegistryOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_MCP_CREDENTIAL_IDLE_TTL_MS;
    this.clock = options.clock ?? (() => Date.now());
  }

  get size(): number {
    return this.byTokenHash.size;
  }

  issue(scope: McpSessionScope): IssuedMcpCredential {
    const credentialId = crypto.randomUUID();
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashBearerToken(token);
    const now = this.clock();

    const entry: McpCredentialEntry = {
      credentialId,
      tokenHash,
      scope: {
        ...scope,
        depth: scope.depth ?? 0,
      },
      createdAt: now,
      lastUsedAt: now,
    };

    this.byTokenHash.set(tokenHash, entry);
    this.byCredentialId.set(credentialId, entry);

    let ids = this.byConversationId.get(scope.conversationId);
    if (!ids) {
      ids = new Set();
      this.byConversationId.set(scope.conversationId, ids);
    }
    ids.add(credentialId);

    return { credentialId, token, scope: entry.scope };
  }

  resolve(token: string, sourceHostRef: HostRef): ResolveMcpCredentialResult {
    if (!token) return { ok: false, reason: 'unknown' };
    const tokenHash = hashBearerToken(token);
    const entry = this.byTokenHash.get(tokenHash);
    if (!entry) return { ok: false, reason: 'unknown' };

    const now = this.clock();
    if (now - entry.lastUsedAt > this.idleTtlMs) {
      this.revokeCredential(entry.credentialId);
      return { ok: false, reason: 'expired' };
    }

    if (formatHostRef(entry.scope.hostRef) !== formatHostRef(sourceHostRef)) {
      return { ok: false, reason: 'host_mismatch' };
    }

    entry.lastUsedAt = now;
    return { ok: true, entry };
  }

  touchConversation(conversationId: string): void {
    const ids = this.byConversationId.get(conversationId);
    if (!ids) return;
    const now = this.clock();
    for (const credentialId of ids) {
      const entry = this.byCredentialId.get(credentialId);
      if (entry) entry.lastUsedAt = now;
    }
  }

  revokeCredential(credentialId: string): boolean {
    const entry = this.byCredentialId.get(credentialId);
    if (!entry) return false;
    this.byCredentialId.delete(credentialId);
    this.byTokenHash.delete(entry.tokenHash);
    const ids = this.byConversationId.get(entry.scope.conversationId);
    if (ids) {
      ids.delete(credentialId);
      if (ids.size === 0) this.byConversationId.delete(entry.scope.conversationId);
    }
    return true;
  }

  revokeByConversation(conversationId: string): number {
    const ids = this.byConversationId.get(conversationId);
    if (!ids) return 0;
    const toRevoke = [...ids];
    for (const credentialId of toRevoke) {
      this.revokeCredential(credentialId);
    }
    return toRevoke.length;
  }

  revokeAll(): void {
    this.byTokenHash.clear();
    this.byCredentialId.clear();
    this.byConversationId.clear();
  }
}

export function hashBearerToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

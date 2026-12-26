import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LOCAL_HOST_REF } from '#primitives/host/api';
import { hostFileRef, parseNativeAbsolute } from '#primitives/path/api';
import { createSessionKiller, type WorkspaceSessionClients } from './session-cleanup';
import { WorkspaceSessionGc } from './session-gc';

describe('WorkspaceSessionGc', () => {
  it('continues killing sessions after an ACP kill throws', async () => {
    const workspacePaths = [
      path.join(tmpdir(), `emdash-gc-${randomUUID()}-one`),
      path.join(tmpdir(), `emdash-gc-${randomUUID()}-two`),
    ];
    const parsed = workspacePaths.map((workspacePath) => {
      const result = parseNativeAbsolute(workspacePath);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    });
    const terminate = vi.fn().mockRejectedValue(new Error('ACP is stuck'));
    const deleteSession = vi.fn().mockResolvedValue({ success: true, data: undefined });
    const kill = vi.fn().mockResolvedValue({ success: true, data: undefined });
    const clients = {
      acp: {
        sessions: {
          state: () => ({
            snapshot: async () => ({
              data: {
                acpOne: { conversationId: 'acp-one', cwd: workspacePaths[0] },
                acpTwo: { conversationId: 'acp-two', cwd: workspacePaths[1] },
              },
            }),
          }),
        },
        terminate,
      },
      tuiAgents: {
        sessions: {
          state: () => ({
            snapshot: async () => ({
              data: {
                tuiOne: { conversationId: 'tui-one', cwd: workspacePaths[0] },
                tuiTwo: { conversationId: 'tui-two', cwd: workspacePaths[1] },
              },
            }),
          }),
        },
        delete: deleteSession,
      },
      terminals: {
        sessions: {
          state: () => ({
            snapshot: async () => ({
              data: {
                terminalOne: {
                  key: { id: 'terminal-one', workspace: hostFileRef(LOCAL_HOST_REF, parsed[0]) },
                },
                terminalTwo: {
                  key: { id: 'terminal-two', workspace: hostFileRef(LOCAL_HOST_REF, parsed[1]) },
                },
              },
            }),
          }),
        },
        kill,
      },
    } as unknown as WorkspaceSessionClients;
    const errors: unknown[] = [];
    const gc = new WorkspaceSessionGc({
      clients,
      killSessions: createSessionKiller(clients),
      intervalMs: 60_000,
      onError: (error) => errors.push(error),
    });

    await gc.runOnce();

    expect(terminate).toHaveBeenCalledTimes(2);
    expect(deleteSession).toHaveBeenCalledTimes(2);
    expect(kill).toHaveBeenCalledTimes(2);
    expect(deleteSession).toHaveBeenCalledWith({ conversationId: 'tui-one' });
    expect(deleteSession).toHaveBeenCalledWith({ conversationId: 'tui-two' });
    expect(kill).toHaveBeenCalledWith({ key: expect.objectContaining({ id: 'terminal-one' }) });
    expect(kill).toHaveBeenCalledWith({ key: expect.objectContaining({ id: 'terminal-two' }) });
    expect(errors).toHaveLength(0);
  });
});

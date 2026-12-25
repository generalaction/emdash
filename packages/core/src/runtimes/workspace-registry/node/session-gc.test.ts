import { describe, expect, it, vi } from 'vitest';
import { LOCAL_HOST_REF } from '#primitives/host/api';
import { hostFileRef, parseNativeAbsolute } from '#primitives/path/api';
import type { WorkspaceSessionClients } from './session-cleanup';
import { killSessionsUnderPath } from './session-gc';

describe('WorkspaceSessionGc', () => {
  it('one failed kill does not stop the others', async () => {
    const parsed = parseNativeAbsolute('/workspace/repo');
    if (!parsed.success) throw new Error(parsed.error.message);
    const terminate = vi.fn().mockResolvedValue({
      success: false,
      error: { type: 'runtime-unavailable', message: 'ACP is stuck' },
    });
    const deleteSession = vi.fn().mockResolvedValue({ success: true, data: undefined });
    const kill = vi.fn().mockResolvedValue({ success: true, data: undefined });
    const clients = {
      acp: {
        sessions: {
          state: () => ({
            snapshot: async () => ({
              data: { acp: { conversationId: 'acp', cwd: '/workspace/repo' } },
            }),
          }),
        },
        terminate,
      },
      tuiAgents: {
        sessions: {
          state: () => ({
            snapshot: async () => ({
              data: { tui: { conversationId: 'tui', cwd: '/workspace/repo' } },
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
                terminal: {
                  key: {
                    id: 'terminal',
                    workspace: hostFileRef(LOCAL_HOST_REF, parsed.data),
                  },
                },
              },
            }),
          }),
        },
        kill,
      },
    } as unknown as WorkspaceSessionClients;

    const result = await killSessionsUnderPath(clients, parsed.data);

    expect(result).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('ACP') },
    });
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(deleteSession).toHaveBeenCalledWith({ conversationId: 'tui' });
    expect(kill).toHaveBeenCalledWith({ key: expect.objectContaining({ id: 'terminal' }) });
  });
});

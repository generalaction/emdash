import { describe, expect, it, vi } from 'vitest';
import { resolveQuitGuards } from './app-shutdown-lifecycle';

const summary = {
  acpSessions: 0,
  localTuiSessions: 0,
  remoteSessions: 0,
  terminals: 0,
  incomplete: false,
};

describe('resolveQuitGuards', () => {
  it('does not discard changes until the final quit confirmation succeeds', async () => {
    const discardAllDirty = vi.fn();
    const activeRequestId = { current: 'request-1' };

    const result = await resolveQuitGuards({
      requestId: 'request-1',
      summary,
      activeRequestId,
      dirtyCount: 1,
      openUnsavedChangesModal: async () => ({ success: true, data: 'discard' as const }),
      saveAllDirty: async () => true,
      discardAllDirty,
      openConfirmQuitModal: async () => ({ success: false }),
    });

    expect(result).toBe(false);
    expect(discardAllDirty).not.toHaveBeenCalled();
  });

  it('discards changes after the final quit confirmation succeeds', async () => {
    const discardAllDirty = vi.fn();
    const activeRequestId = { current: 'request-1' };

    const result = await resolveQuitGuards({
      requestId: 'request-1',
      summary,
      activeRequestId,
      dirtyCount: 1,
      openUnsavedChangesModal: async () => ({ success: true, data: 'discard' as const }),
      saveAllDirty: async () => true,
      discardAllDirty,
      openConfirmQuitModal: async () => ({ success: true, data: undefined }),
    });

    expect(result).toBe(true);
    expect(discardAllDirty).toHaveBeenCalledOnce();
  });
});

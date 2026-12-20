import { formatHostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { describe, expect, it, vi } from 'vitest';
import { ConversationManagerStore } from '@core/features/conversations/api/browser/conversation-manager';
import {
  ACP_DRAFT_MAX_LENGTH,
  type AcpDraftState,
} from '@core/features/conversations/contributions/mementos';
import { ClosedQueue } from './closed-queue';

const calls = vi.hoisted(() => ({
  acp: vi.fn(),
  mementos: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}));
const live = vi.hoisted(() => ({
  observe: vi.fn(),
  remote: vi.fn(),
  listener: undefined as ((snapshot: { value: unknown }) => void) | undefined,
}));
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: calls.acp,
}));
vi.mock('@core/primitives/mementos/browser', () => ({ getMementoClient: calls.mementos }));
vi.mock('@emdash/ui/react/primitives', () => ({ toast: { info: calls.info, error: calls.error } }));
vi.mock('@emdash/wire/state', () => ({ observe: live.observe, remote: live.remote }));
vi.mock('@core/features/editor/api/browser/open-file-in-file-editor', () => ({
  makeFileLinkHandlers: () => ({}),
}));
vi.mock('@core/features/terminals/api/browser/pty/pty', () => ({
  FrontendPty: class {
    dispose = vi.fn();
  },
}));

function fixture(text = 'prior', editing = false) {
  vi.clearAllMocks();
  live.listener = undefined;
  const manager = new ConversationManagerStore(
    'p',
    't',
    [
      {
        id: 'c',
        projectId: 'p',
        taskId: 't',
        title: 'test',
        providerId: 'codex',
        type: 'acp',
        lastInteractedAt: null,
        isInitialConversation: false,
      },
    ],
    () => formatHostRef(LOCAL_HOST_REF),
    {
      state: { kind: 'ready', hostGeneration: 1 },
      liveAction: { kind: 'enabled' },
      observe: vi.fn(),
      requireLive: vi.fn(),
      recover: vi.fn(),
    }
  );
  const emit = (lifecycle: string, suspended = false) =>
    (
      manager as unknown as { handleAcpSessionListChanged(list: Record<string, unknown>): void }
    ).handleAcpSessionListChanged({ c: { lifecycle, queuedPromptCount: 0, suspended } });
  const returnedPrompts = [
    {
      id: 'one',
      text: 'first',
      hiddenContext: 'private',
      attachments: [{ type: 'attachment', id: 'image', mimeType: 'image/png' }],
    },
    { id: 'unrelated', text: 'other' },
  ];
  let state: { suspended: true; returnedPrompts: typeof returnedPrompts } = {
    suspended: true,
    returnedPrompts,
  };
  const snapshot = vi.fn(async () => ({ data: state }));
  const remove = vi.fn(async () => ({ success: true }));
  calls.acp.mockResolvedValue({
    acp: { session: { state: () => ({ snapshot }) }, deleteQueuedPrompt: remove },
  });
  const base: AcpDraftState = { version: '1', text, attachments: [] };
  let saved = base;
  const draft = {
    ready: Promise.resolve(),
    hasStoredValue: true,
    get value() {
      return saved;
    },
    update: vi.fn((value: AcpDraftState) => {
      saved = value;
    }),
    dispose: vi.fn(async () => {}),
  };
  const create = vi.fn(() => draft);
  const row = vi.fn(async () => ({ data: { data: JSON.stringify(saved) } }));
  calls.mementos.mockReturnValue({
    createPersistentHandle: create,
    wire: { memento: { state: () => ({ snapshot: row }) } },
  });
  const edit = editing ? { id: 'one', text: 'unsaved' } : undefined;
  const marker = new ClosedQueue(new Set(['one']), 1, base, edit);
  manager.pendingAcpReturns.set('c', marker);
  live.remote.mockReturnValue(() => ({ states: { state: {} } }));
  live.observe.mockImplementation((_node, listener) => {
    live.listener = listener;
  });
  return {
    manager,
    emit,
    marker,
    remove,
    create,
    draft,
    row,
    snapshot,
    edit,
    returnedPrompts,
    setReturned: (next: typeof returnedPrompts) => {
      state = { suspended: true, returnedPrompts: next };
    },
  };
}

describe('a queued local chat after final release', () => {
  it.each(['ready', 'working'])(
    'keeps IDs through %s with no queued entries until suspension',
    async (lifecycle) => {
      const x = fixture();
      try {
        x.emit(lifecycle);
        x.emit('closed');
        expect(x.snapshot).not.toHaveBeenCalled();
        expect(x.create).not.toHaveBeenCalled();
        x.emit('closed', true);
        x.emit('closed', true);
        await x.marker.pending;
        expect(x.snapshot).toHaveBeenCalledOnce();
        expect(x.draft.update).toHaveBeenCalledWith({
          version: '1',
          text: 'prior\n\nfirst',
          attachments: [{ id: 'image', mimeType: 'image/png' }],
        });
        expect(x.remove.mock.calls).toEqual([[{ conversationId: 'c', id: 'one' }]]);
        expect(calls.info).toHaveBeenCalledOnce();
        expect(x.manager.pendingAcpReturns.size).toBe(0);
      } finally {
        x.manager.dispose();
      }
    }
  );

  it('restores the refused head before the tail even if the tail ID was recorded first', async () => {
    const x = fixture();
    try {
      const marker = new ClosedQueue(new Set(['unrelated', 'one']), 1, x.draft.value);
      x.manager.pendingAcpReturns.set('c', marker);
      x.emit('closed', true);
      await marker.pending;
      expect(x.draft.update).toHaveBeenCalledWith({
        version: '1',
        text: 'prior\n\nfirst\n\nother',
        attachments: [{ id: 'image', mimeType: 'image/png' }],
      });
      expect(x.remove.mock.calls).toEqual([
        [{ conversationId: 'c', id: 'one' }],
        [{ conversationId: 'c', id: 'unrelated' }],
      ]);
      expect(calls.info).toHaveBeenCalledOnce();
    } finally {
      x.manager.dispose();
    }
  });

  it('leaves the batch for reopen if an unknown return precedes a known edit', async () => {
    const x = fixture('prior', true);
    try {
      x.returnedPrompts.reverse();
      x.emit('closed', true);
      await x.marker.pending;
      expect(x.create).not.toHaveBeenCalled();
      expect(x.remove).not.toHaveBeenCalled();
      expect(calls.info).not.toHaveBeenCalled();
      expect(calls.error).not.toHaveBeenCalled();
      expect(x.manager.pendingAcpReturns.get('c')).toEqual({ edit: x.edit });
    } finally {
      x.manager.dispose();
    }
  });

  it('keeps only the unsaved edit association on a rejected removal', async () => {
    const x = fixture('prior', true);
    try {
      x.remove.mockRejectedValueOnce(new Error('unavailable'));
      x.emit('closed', true);
      await x.marker.pending;
      expect(x.draft.update).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'prior\n\nunsaved' })
      );
      expect(x.manager.pendingAcpReturns.get('c')).toEqual({ edit: x.edit });
      expect(calls.info).toHaveBeenCalledOnce();
      expect(calls.error).toHaveBeenCalledOnce();
    } finally {
      x.manager.dispose();
    }
    expect(x.manager.pendingAcpReturns.size).toBe(0);
  });

  it.each(['overflow', 'failed', 'incomplete'])('retains returns on %s save', async (mode) => {
    const x = fixture(mode === 'overflow' ? 'a'.repeat(ACP_DRAFT_MAX_LENGTH) : 'prior');
    try {
      if (mode === 'failed') x.draft.dispose.mockRejectedValueOnce(new Error('failed'));
      if (mode === 'incomplete')
        x.row.mockResolvedValue({ data: { data: JSON.stringify(x.draft.value) } });
      x.emit('closed', true);
      await x.marker.pending;
      expect(x.draft.update).toHaveBeenCalledTimes(mode === 'overflow' ? 0 : 1);
      expect(x.draft.dispose).toHaveBeenCalledOnce();
      expect(x.remove).not.toHaveBeenCalled();
      expect(calls.info).not.toHaveBeenCalled();
      expect(calls.error).toHaveBeenCalledOnce();
      expect(x.manager.pendingAcpReturns.size).toBe(0);
    } finally {
      x.manager.dispose();
    }
  });

  it('appends a late returned prompt through the live state watcher', async () => {
    const x = fixture();
    try {
      const late = { id: 'late', text: 'late' };
      const marker = new ClosedQueue(new Set(['one', late.id]), 1, x.draft.value);
      x.manager.pendingAcpReturns.set('c', marker);
      x.emit('closed', true);
      await marker.pending;
      expect(x.draft.update).toHaveBeenCalledWith({
        version: '1',
        text: 'prior\n\nfirst',
        attachments: [{ id: 'image', mimeType: 'image/png' }],
      });
      expect(x.manager.pendingAcpReturns.get('c')).toBe(marker);
      expect(live.listener).toBeDefined();

      x.setReturned([late]);
      live.listener?.({ value: { suspended: true, returnedPrompts: [late] } });
      await marker.pending;
      expect(x.draft.update).toHaveBeenLastCalledWith({
        version: '1',
        text: 'prior\n\nfirst\n\nlate',
        attachments: [{ id: 'image', mimeType: 'image/png' }],
      });
      expect(x.remove.mock.calls).toEqual([
        [{ conversationId: 'c', id: 'one' }],
        [{ conversationId: 'c', id: late.id }],
      ]);
      expect(calls.error).not.toHaveBeenCalled();
      expect(x.manager.pendingAcpReturns.size).toBe(0);

      const updates = x.draft.update.mock.calls.length;
      live.listener?.({ value: { suspended: true, returnedPrompts: [late] } });
      await Promise.resolve();
      expect(x.draft.update).toHaveBeenCalledTimes(updates);
    } finally {
      x.manager.dispose();
    }
  });

  it('preserves an edit across an empty first batch before the edited prompt arrives', async () => {
    const x = fixture('prior', true);
    try {
      const marker = new ClosedQueue(new Set(['one']), 1, x.draft.value, x.edit);
      x.manager.pendingAcpReturns.set('c', marker);
      x.setReturned([]);
      x.emit('closed', true);
      await marker.pending;
      expect(live.listener).toBeDefined();

      expect(x.snapshot).toHaveBeenCalledOnce();
      expect(x.draft.update).not.toHaveBeenCalled();
      expect(marker.edit).toEqual(x.edit);

      x.setReturned([x.returnedPrompts[0]]);
      live.listener?.({
        value: { suspended: true, returnedPrompts: [x.returnedPrompts[0]] },
      });
      await marker.pending;

      expect(x.draft.update).toHaveBeenLastCalledWith({
        version: '1',
        text: 'prior\n\nunsaved',
        attachments: [{ id: 'image', mimeType: 'image/png' }],
      });
      expect(x.remove).toHaveBeenCalledWith({ conversationId: 'c', id: 'one' });
      expect(x.manager.pendingAcpReturns.size).toBe(0);
    } finally {
      x.manager.dispose();
    }
  });

  it('ignores empty suspended ticks and cleans up when the session resumes', async () => {
    const x = fixture();
    try {
      const marker = new ClosedQueue(new Set(['one', 'late']), 1, x.draft.value);
      x.manager.pendingAcpReturns.set('c', marker);
      x.emit('closed', true);
      await marker.pending;
      expect(live.listener).toBeDefined();

      const snapshots = x.snapshot.mock.calls.length;
      live.listener?.({ value: undefined });
      live.listener?.({ value: { suspended: true, returnedPrompts: [] } });
      await Promise.resolve();
      expect(x.snapshot).toHaveBeenCalledTimes(snapshots);
      expect(x.manager.pendingAcpReturns.get('c')).toBe(marker);

      live.listener?.({ value: { suspended: false, returnedPrompts: [] } });
      expect(x.manager.pendingAcpReturns.size).toBe(0);
      live.listener?.({
        value: { suspended: true, returnedPrompts: [{ id: 'late', text: 'late' }] },
      });
      await Promise.resolve();
      expect(x.snapshot).toHaveBeenCalledTimes(snapshots);
    } finally {
      x.manager.dispose();
    }
  });
});

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DraftCommentsStore } from '@core/features/source-control/api/browser/diff-view/stores/draft-comments-store';
import type { AddContextPopoverProps } from '@core/features/tasks/browser/context-bar/add-context-popover';
import type { ContextAction } from '@core/features/tasks/browser/context-bar/context-actions';

const mocks = vi.hoisted(() => ({
  popover: undefined as AddContextPopoverProps | undefined,
  hostDisabledReason: null as string | null,
  drafts: undefined as unknown,
  session: {
    sessionId: 'session-1',
    connect: vi.fn(async () => {}),
    canAcceptUserInput: vi.fn(() => true),
    pty: { sendInput: vi.fn(), terminal: { focus: vi.fn() } },
  },
}));

vi.mock('@core/features/library/api/browser/prompts/use-prompt-library', () => ({
  usePromptLibrary: () => ({ value: [], isSaving: false }),
}));
vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ update: vi.fn(), isSaving: false }),
}));
vi.mock('@core/features/source-control/contributions/browser/task-stores', () => ({
  draftCommentsStoreToken: {},
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getRegisteredTaskData: () => ({}),
  getTaskStore: () => ({ get: () => mocks.drafts }),
}));
vi.mock('@core/features/tasks/browser/context-bar/add-context-popover', () => ({
  AddContextPopover: (props: AddContextPopoverProps) => {
    mocks.popover = props;
    return null;
  },
}));
vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project-1', taskId: 'task-1' }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => ({ paneLayout: { activePaneId: 'pane-1' } }),
  useConversations: () => ({
    sessions: new Map([['conversation-1', mocks.session]]),
    conversations: new Map([['conversation-1', { data: { providerId: 'claude' } }]]),
  }),
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: () => mocks.hostDisabledReason },
}));
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({ paneId: 'pane-1' }),
}));

import { ContextBar } from './context-bar';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('ContextBar draft comments', () => {
  let drafts: DraftCommentsStore;

  const addDraft = (content: string) =>
    drafts.addComment({
      target: { kind: 'working-tree', group: 'disk', path: 'src/a.ts' },
      lineNumber: 1,
      content,
    });

  beforeEach(() => {
    mocks.hostDisabledReason = null;
    mocks.session.canAcceptUserInput.mockReturnValue(true);
    drafts = new DraftCommentsStore('task-1');
    mocks.drafts = drafts;
    addDraft('first');
  });

  async function render(): Promise<ContextAction | undefined> {
    await act(async () => root.render(<ContextBar conversationId="conversation-1" hideTrigger />));
    return mocks.popover!.actions.find((action) => action.kind === 'draft-comments');
  }

  const apply = (action: ContextAction | undefined) =>
    act(async () => mocks.popover!.onApplyAction('comments', action!, { andSend: true }));

  it('keeps draft comments when the agent cannot accept input', async () => {
    const action = await render();
    mocks.session.canAcceptUserInput.mockReturnValue(false);
    await apply(action);

    expect(drafts.count).toBe(1);
    expect(mocks.session.pty.sendInput).not.toHaveBeenCalledWith('\r');
  });

  it('removes only the comments the agent received', async () => {
    const action = await render();
    mocks.session.connect.mockImplementationOnce(async () => {
      addDraft('added while connecting');
    });
    await apply(action);

    expect(drafts.comments.map((comment) => comment.content)).toEqual(['added while connecting']);
    expect(mocks.session.pty.sendInput).toHaveBeenLastCalledWith('\r');
  });

  it('is disabled with the reason while the host is unavailable', async () => {
    mocks.hostDisabledReason = 'Host is offline.';
    expect(await render()).toBeUndefined();
    expect(mocks.popover).toMatchObject({ disabled: true, emptyMessage: 'Host is offline.' });
  });
});

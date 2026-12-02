import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Automation } from '@core/primitives/automations/api';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const formMock = vi.hoisted(() => ({
  branchName: 'app/nightly',
  branchPrefixPending: true,
}));

const mutateAsync = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('./use-automations', () => ({
  useUpdateAutomation: () => ({ mutateAsync, error: null, isPending: false }),
  useAutomationTargetAvailability: () => ({ data: { available: true } }),
}));

vi.mock('./useAutomationFormState', () => ({
  useAutomationFormState: () => {
    const resolvedConfig = {
      workspace: { kind: 'new-worktree' },
      git: { kind: 'create-branch', branchName: formMock.branchName },
    };
    return {
      effectiveProjectId: 'project-1',
      prompt: 'Run the nightly checks',
      provider: 'claude',
      model: undefined,
      triggerConfig: { expr: '0 3 * * *', tz: 'UTC' },
      cronTz: 'UTC',
      // The create-branch preset is not valid while the prefix is pending.
      canSave: !formMock.branchPrefixPending,
      saveBlockedReason: undefined,
      name: 'Nightly',
      workspaceConfig: {
        resolvedConfig,
        branchNameState: { branchPrefixPending: formMock.branchPrefixPending },
      },
      initialConversation: { autoApprove: false, useChatUi: false, options: {} },
      buildTaskConfig: () => ({ workspaceConfig: resolvedConfig }),
      buildConversationConfig: () => ({ prompt: 'Run the nightly checks', provider: 'claude' }),
      setCronExpr: vi.fn(),
    };
  },
}));

const { useAutomationSettingsAutoSave } = await import('./useAutomationSettingsAutoSave');

const automation = { id: 'automation-1', name: 'Nightly' } as Automation;

function Probe() {
  useAutomationSettingsAutoSave(automation);
  return null;
}

describe('useAutomationSettingsAutoSave workspace config', () => {
  let dom: JSDOM;
  let root: Root;

  beforeEach(() => {
    formMock.branchName = 'app/nightly';
    formMock.branchPrefixPending = true;
    mutateAsync.mockClear();
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    root = createRoot(dom.window.document.getElementById('root') as HTMLDivElement);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    dom.window.close();
  });

  const render = () =>
    act(async () => {
      root.render(React.createElement(Probe));
    });

  it('does not save when the project prefix loads after the automation opens', async () => {
    await render();

    formMock.branchName = 'proj/nightly';
    formMock.branchPrefixPending = false;
    await render();
    await render();

    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it('saves a workspace config change made after the project settings load', async () => {
    await render();
    formMock.branchName = 'proj/nightly';
    formMock.branchPrefixPending = false;
    await render();

    formMock.branchName = 'proj/weekly';
    await render();

    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'automation-1',
        patch: expect.objectContaining({
          taskConfig: expect.objectContaining({
            workspaceConfig: expect.objectContaining({
              git: { kind: 'create-branch', branchName: 'proj/weekly' },
            }),
          }),
        }),
      })
    );
  });
});

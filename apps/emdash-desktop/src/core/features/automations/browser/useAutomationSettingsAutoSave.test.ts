import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Automation } from '@core/primitives/automations/api';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const formMock = vi.hoisted(() => ({
  gitKind: 'create-branch' as 'create-branch' | 'use-branch',
  branchName: 'app/nightly',
  fromBranch: 'main',
  canSave: true,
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
      git:
        formMock.gitKind === 'create-branch'
          ? {
              kind: 'create-branch',
              branchName: formMock.branchName,
              fromBranch: { type: 'local', branch: formMock.fromBranch },
            }
          : { kind: 'use-branch', branchName: formMock.fromBranch },
    };
    return {
      effectiveProjectId: 'project-1',
      prompt: 'Run the nightly checks',
      provider: 'claude',
      model: undefined,
      triggerConfig: { expr: '0 3 * * *', tz: 'UTC' },
      cronTz: 'UTC',
      canSave: formMock.canSave,
      saveBlockedReason: undefined,
      name: 'Nightly',
      workspaceConfig: {
        resolvedConfig,
        branchSelection: {
          setSelectedBranch: (branch: { branch: string }) => (formMock.fromBranch = branch.branch),
          setCreateBranchAndWorktree: (create: boolean) =>
            (formMock.gitKind = create ? 'create-branch' : 'use-branch'),
        },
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

let latest: ReturnType<typeof useAutomationSettingsAutoSave> | undefined;
function Probe() {
  latest = useAutomationSettingsAutoSave(automation);
  return null;
}

// An edit goes through the form's setters, as the controls call them.
const selectBranch = (branch: string) =>
  act(async () =>
    latest?.formState.workspaceConfig.branchSelection.setSelectedBranch({ type: 'local', branch })
  );

// The generated branch name the editor shows as the project settings request
// goes through each state. Automations never use it.
const settingsStates: Array<[string, string[]]> = [
  ['fast', ['proj/nightly']],
  ['slow', ['app/nightly', 'proj/nightly']],
  ['failing', ['app/nightly', 'app/nightly']],
  ['hanging', ['app/nightly']],
  ['retried after a failure', ['app/nightly', 'app/nightly', 'proj/nightly']],
];

describe('useAutomationSettingsAutoSave workspace config', () => {
  let dom: JSDOM;
  let root: Root;

  beforeEach(() => {
    formMock.gitKind = 'create-branch';
    formMock.branchName = 'app/nightly';
    formMock.fromBranch = 'main';
    formMock.canSave = true;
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

  async function goThrough(branchNames: string[], edit?: () => Promise<void>) {
    for (const [index, branchName] of branchNames.entries()) {
      formMock.branchName = branchName;
      await render();
      if (index === 0) await edit?.();
    }
    await render();
  }

  const savedFromBranch = (branch: string) =>
    expect.objectContaining({
      id: 'automation-1',
      patch: expect.objectContaining({
        taskConfig: expect.objectContaining({
          workspaceConfig: expect.objectContaining({
            git: expect.objectContaining({ fromBranch: { type: 'local', branch } }),
          }),
        }),
      }),
    });

  it.each(settingsStates)('does not save on open when the settings are %s', async (_, names) => {
    await goThrough(names);

    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it.each(settingsStates)(
    'saves an edit made while the settings are %s, once',
    async (_, names) => {
      await goThrough(names, () => selectBranch('develop'));

      expect(mutateAsync).toHaveBeenCalledTimes(1);
      expect(mutateAsync).toHaveBeenCalledWith(savedFromBranch('develop'));
    }
  );

  it.each(settingsStates)('saves an edit made after the settings were %s', async (_, names) => {
    await goThrough(names);
    await selectBranch('develop');
    await render();

    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync).toHaveBeenCalledWith(savedFromBranch('develop'));
  });

  it('saves a switch away from creating a branch', async () => {
    await render();
    await act(async () =>
      latest?.formState.workspaceConfig.branchSelection.setCreateBranchAndWorktree(false)
    );
    await render();

    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });

  it('saves an edit made while the form cannot be saved once it can', async () => {
    formMock.canSave = false;
    await render();
    await selectBranch('develop');
    await render();
    expect(mutateAsync).not.toHaveBeenCalled();

    formMock.canSave = true;
    await render();

    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync).toHaveBeenCalledWith(savedFromBranch('develop'));
  });
});

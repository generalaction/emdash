import '@emdash/ui/style.css';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceConfigState } from '@core/features/tasks/api/browser/create-task-modal/use-workspace-config';
import { NewWorktreePanel } from './new-worktree-panel';
import { PrNewBranchPanel } from './pr-new-branch-panel';

vi.mock('@core/features/tasks/contributions/browser/task-config/task-config-context', () => ({
  useTaskConfig: () => ({ autoBranchName: false }),
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

function workspaceConfig(push: {
  hasPushRemote: boolean;
  pushBranch: boolean;
  remotesLoading?: boolean;
}): WorkspaceConfigState {
  return {
    branchSelection: {
      selectedBranch: { type: 'local', branch: 'main' },
      setSelectedBranch: () => {},
      createBranchAndWorktree: true,
      setCreateBranchAndWorktree: () => {},
      pushBranch: push.pushBranch,
      setPushBranch: () => {},
      pushBranchChosen: push.pushBranch,
      hasPushRemote: push.hasPushRemote,
    },
    branchNameState: {
      branchName: 'task-branch',
      setBranchName: () => {},
      branchAlreadyExists: false,
    },
    branchConflict: null,
    setupSteps: [],
    remotesLoading: push.remotesLoading ?? false,
    pushRemotePending: push.remotesLoading === true && push.pushBranch,
  } as unknown as WorkspaceConfigState;
}

const panels = [
  ['new worktree', NewWorktreePanel],
  ['new branch from a pull request', PrNewBranchPanel],
] as const;

describe.each(panels)('the %s panel push switch', (_name, Panel) => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function render(push: {
    hasPushRemote: boolean;
    pushBranch: boolean;
    remotesLoading?: boolean;
  }) {
    await act(async () => {
      root.render(<Panel workspaceConfig={workspaceConfig(push)} />);
    });
    return host.querySelector('[role="switch"]');
  }

  it('is shown when the project has a push remote', async () => {
    const toggle = await render({ hasPushRemote: true, pushBranch: true });
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
  });

  it('is hidden without a push remote while publishing is off', async () => {
    expect(await render({ hasPushRemote: false, pushBranch: false })).toBeNull();
  });

  it('stays visible to turn publishing off when it is on without a push remote', async () => {
    const toggle = await render({ hasPushRemote: false, pushBranch: true });
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
  });

  it('stays visible after publishing is turned off while remotes load', async () => {
    function StatefulPanel() {
      const [pushBranch, setPushBranch] = useState(true);
      const config = workspaceConfig({
        hasPushRemote: false,
        pushBranch,
        remotesLoading: true,
      });
      config.branchSelection.setPushBranch = setPushBranch;
      return <Panel workspaceConfig={config} />;
    }

    await act(async () => root.render(<StatefulPanel />));
    const toggle = host.querySelector('[role="switch"]');
    expect(toggle).not.toBeNull();
    await act(async () => (toggle as HTMLElement).click());

    expect(host.querySelector('[role="switch"]')).not.toBeNull();
    expect(host.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false');
  });

  it('shows the pending note while remotes are still loading', async () => {
    const toggle = await render({
      hasPushRemote: false,
      pushBranch: true,
      remotesLoading: true,
    });
    expect(toggle).not.toBeNull();
    expect(host.textContent).toContain('Checking remotes…');
  });
});

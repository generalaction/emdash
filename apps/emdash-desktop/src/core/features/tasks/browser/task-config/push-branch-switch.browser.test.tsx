import '@emdash/ui/style.css';
import { act } from 'react';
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
  pushRemotePending?: boolean;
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
    pushRemotePending: push.pushRemotePending ?? false,
    stalePushRemote: null,
    branchConflict: null,
    setupSteps: [],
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
    pushRemotePending?: boolean;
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

  it('stays visible with a pending note while remotes are still loading', async () => {
    const toggle = await render({
      hasPushRemote: false,
      pushBranch: false,
      pushRemotePending: true,
    });
    expect(toggle).not.toBeNull();
    expect(host.textContent).toContain('Checking remotes…');
  });
});

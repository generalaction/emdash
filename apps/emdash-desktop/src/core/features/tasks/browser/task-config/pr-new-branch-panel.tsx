import { Field, Switch } from '@emdash/ui/react/primitives';
import { BranchNameField } from './branch-name-field';
import type { WorkspacePanelProps } from './new-worktree-panel';
import { SetupStepPreview } from './setup-step-preview';

export function PrNewBranchPanel({ workspaceConfig }: WorkspacePanelProps) {
  const { branchSelection, branchNameState, setupSteps } = workspaceConfig;
  const { hasPushRemote, pushBranch, setPushBranch } = branchSelection;

  return (
    <div className="flex flex-col gap-3">
      <BranchNameField state={branchNameState} />
      {(hasPushRemote || pushBranch || workspaceConfig.pushRemotePending) && (
        <Field.Root orientation="horizontal">
          <Switch checked={pushBranch} onCheckedChange={setPushBranch} />
          <Field.Label>Push branch to remote</Field.Label>
          {workspaceConfig.pushRemotePending && (
            <span className="text-xs text-foreground-muted">Checking remotes…</span>
          )}
        </Field.Root>
      )}
      <SetupStepPreview steps={setupSteps} />
    </div>
  );
}

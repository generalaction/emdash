import { Input, Label, Switch } from '@emdash/ui/react/primitives';
import { BRANCH_EXISTS_REASON } from '@core/features/tasks/api/browser/create-task-modal/use-workspace-config';
import type { BranchNameState } from '@core/features/tasks/browser/create-task-modal/use-branch-name';
import { useTaskConfig } from '@core/features/tasks/contributions/browser/task-config/task-config-context';

interface BranchNameFieldProps {
  state: Pick<BranchNameState, 'branchName' | 'setBranchName' | 'branchAlreadyExists'>;
  pushBranch?: boolean;
  onPushBranchChange?: (value: boolean) => void;
  pushPending?: boolean;
}

export function BranchNameField({
  state,
  pushBranch,
  onPushBranchChange,
  pushPending = false,
}: BranchNameFieldProps) {
  const { autoBranchName } = useTaskConfig();
  const { branchName, setBranchName, branchAlreadyExists } = state;
  const showPush = pushBranch !== undefined && onPushBranchChange !== undefined;

  return (
    <div className="flex flex-col rounded-lg border border-border px-2.5 py-2">
      <span className="flex items-center gap-1.5 text-xs text-foreground-passive">Branch name</span>
      {autoBranchName ? (
        <span className="py-1 text-sm text-foreground-muted italic">
          Branch name will be auto-generated
        </span>
      ) : (
        <>
          <Input
            bare
            value={branchName}
            aria-invalid={branchAlreadyExists}
            onChange={(e) => setBranchName(e.target.value)}
            placeholder="branch-name"
            className="px-0"
          />
          {branchAlreadyExists && (
            <p role="alert" className="mt-1 text-xs text-foreground-destructive">
              {BRANCH_EXISTS_REASON}
            </p>
          )}
        </>
      )}
      {showPush && (
        <div className="mt-1 flex items-center gap-1.5">
          <Switch
            size="sm"
            aria-label="Push branch to remote"
            checked={pushBranch}
            onCheckedChange={onPushBranchChange}
          />
          <Label>Push branch to remote</Label>
          {pushPending && <span className="text-xs text-foreground-muted">Checking remotes…</span>}
        </div>
      )}
    </div>
  );
}

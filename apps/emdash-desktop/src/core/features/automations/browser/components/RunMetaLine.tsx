import type {
  AutomationRun,
  AutomationRunStatus,
  AutomationRunTriggerKind,
} from '@emdash/core/runtimes/automations/api';
import { AbsoluteTime } from '@emdash/ui/react/primitives';
import { formatRunTriggerKindLabel } from '../automation-run-format';
import { RunStatusBadge } from './RunStatusBadge';

export interface RunMetaLineProps {
  displayTime: number | null;
  triggerKind: AutomationRunTriggerKind;
  runStatus: AutomationRunStatus;
  error: AutomationRun['error'];
}

export function RunMetaLine({ displayTime, triggerKind, runStatus, error }: RunMetaLineProps) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-foreground-muted">
      <span className="flex-1">
        {displayTime ? (
          <div className="flex items-center gap-2">
            <AbsoluteTime className="text-tiny text-foreground-muted" value={displayTime} />
            <span className="text-foreground-passive">•</span>
            <span className="shrink-0 text-tiny text-foreground-passive">
              {formatRunTriggerKindLabel(triggerKind)}
            </span>
          </div>
        ) : (
          <span>—</span>
        )}
      </span>
      <RunStatusBadge status={runStatus} error={error} />
    </div>
  );
}

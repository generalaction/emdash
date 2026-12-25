import type { EmdashExecutableConfig } from '@emdash/core/primitives/emdash-config/api';
import type { Result } from '@emdash/shared';
import { Alert, Button } from '@emdash/ui/react/primitives';
import { useState } from 'react';
import type {
  ProjectLifecycleDomainSnapshot,
  ProjectSettingsError,
} from '../../../api/project-settings-page';
import { CommandList } from './command-list';

export type TeamConfigApprovalActions = {
  approveTeamConfig: (digest: string) => Promise<Result<void, ProjectSettingsError>>;
  revokeTeamConfigApproval: () => Promise<Result<void, ProjectSettingsError>>;
};

/** Reviews the commands in the repository's `.emdash.json`; renders nothing if it has none. */
export function TeamConfigApproval({
  teamConfig,
  teamConfigBlock,
  approveTeamConfig,
  revokeTeamConfigApproval,
}: Pick<ProjectLifecycleDomainSnapshot, 'teamConfig' | 'teamConfigBlock'> &
  TeamConfigApprovalActions) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (teamConfigBlock === 'host-outdated') {
    return (
      <Alert.Root status="warning">
        <Alert.Title>Update this machine&apos;s workspace server</Alert.Title>
        <Alert.Description>
          This repository&apos;s .emdash.json defines commands. The installed workspace server
          can&apos;t ask for approval before running them, so tasks in this project can&apos;t start
          until it is updated.
        </Alert.Description>
      </Alert.Root>
    );
  }
  if (!teamConfig || teamConfig.digest === null) return null;

  const { digest, commands } = teamConfig;
  const approved = teamConfig.status === 'approved';

  const submit = async (action: () => Promise<Result<void, ProjectSettingsError>>) => {
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      if (!result.success) {
        setError(
          'message' in result.error && result.error.message
            ? result.error.message
            : 'Could not update the approval. Try again.'
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Alert.Root status={approved ? 'info' : 'warning'} data-team-config={teamConfig.status}>
      <Alert.Title>
        {approved
          ? 'Commands from .emdash.json are approved'
          : 'Commands from .emdash.json need approval'}
      </Alert.Title>
      <div className="flex flex-col gap-3 text-xs">
        {approved ? (
          <ApprovedCommandsGuidance commands={commands} />
        ) : (
          <Alert.Description>
            This repository defines the commands below. Emdash skips them on this machine until you
            approve them.
          </Alert.Description>
        )}
        <CommandList commands={commands} />
        <Alert.Description>
          Approval covers only these commands as they are in .emdash.json now. If they change, they
          need approval again. Scripts and programs they call are not checked, even when those
          change later.
        </Alert.Description>
        {error ? (
          <p role="alert" className="text-foreground-error">
            {error}
          </p>
        ) : null}
        <div>
          {approved ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void submit(revokeTeamConfigApproval)}
            >
              Revoke approval
            </Button>
          ) : (
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void submit(() => approveTeamConfig(digest))}
            >
              Approve commands
            </Button>
          )}
        </div>
      </div>
    </Alert.Root>
  );
}

/** Approving starts nothing by itself, so this says when each kind of command runs next. */
function ApprovedCommandsGuidance({ commands }: { commands: EmdashExecutableConfig }) {
  const { prepare, setup, run, teardown, shellSetup } = commands;
  const hasStartupScripts = [prepare, setup, run].some((command) => command !== undefined);
  return (
    <>
      {hasStartupScripts ? (
        <Alert.Description>
          Emdash runs these scripts automatically for new tasks, following the auto-run settings
          below. In a task that is already open, run skipped scripts from its Scripts tab, or click
          a skipped step in Activity to open it there.
        </Alert.Description>
      ) : null}
      {teardown !== undefined ? (
        <Alert.Description>
          The teardown script runs when a task is archived or its worktree is deleted. You can also
          run it from a task&apos;s Scripts tab.
        </Alert.Description>
      ) : null}
      {shellSetup !== undefined ? (
        <Alert.Description>
          Shell setup runs in new terminals, including those in open tasks. Terminals that are
          already open don&apos;t change.
        </Alert.Description>
      ) : null}
    </>
  );
}

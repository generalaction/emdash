import { SettingsCard, SettingsRow } from '@emdash/ui/react/patterns';
import { Button, Spinner, toast } from '@emdash/ui/react/primitives';
import { useState } from 'react';
import { getWorkspaceRegistryWireClient } from '@core/features/workspaces/api/browser/client';
import type {
  WorkspaceCleanupPreview,
  WorkspaceCleanupReport,
} from '@core/features/workspaces/api/registry-wire-contract';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { formatBytes } from '@core/primitives/formatting/browser/formatBytes';

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function previewLines(preview: WorkspaceCleanupPreview): string[] {
  const records = plural(preview.deletedRecords, 'removed workspace record');
  const missing = plural(preview.missingWorktrees, 'missing worktree');
  const lines = [`Delete ${records}.`, `Remove ${missing} from the list.`];
  if (preview.waitingForHost > 0) {
    const waiting = plural(preview.waitingForHost, 'record');
    lines.push(`Keep ${waiting} until the host connects and confirms they are gone.`);
  }
  lines.push('Records that a task or project uses stay. Files on disk stay.');
  return lines;
}

function reportSummary(report: WorkspaceCleanupReport): string {
  const parts = [
    `Deleted ${plural(report.deletedRecords, 'record')}`,
    `removed ${plural(report.missingWorktrees, 'missing worktree')}`,
  ];
  if (report.compaction.status === 'done') {
    parts.push(`freed ${formatBytes(report.compaction.bytesFreed)}`);
  }
  return `${parts.join(', ')}.`;
}

const CARD_DESCRIPTION =
  'Delete records of removed workspaces, remove missing worktrees that no task uses, and ' +
  'compact the app database. You see the counts before anything changes.';

/**
 * Explicit, user-triggered cleanup of dead workspace mirror rows and free database
 * pages. Shows the counts before it runs; nothing here runs automatically.
 */
export function WorkspaceCleanupCard() {
  const openConfirm = useOpenModal('confirmActionModal');
  const [busy, setBusy] = useState(false);

  const cleanUp = async () => {
    setBusy(true);
    try {
      const registry = await getWorkspaceRegistryWireClient();
      const preview = await registry.previewWorkspaceCleanup();
      const hasRows = preview.deletedRecords > 0 || preview.missingWorktrees > 0;
      if (!hasRows && preview.database.freeBytes === 0) {
        toast('Nothing to clean up', {
          description:
            preview.waitingForHost > 0
              ? 'Some records wait for their host to connect.'
              : 'The database has no removed records or free space.',
        });
        return;
      }
      const outcome = await openConfirm({
        title: 'Clean up workspace records?',
        description: (
          <ul className="list-disc space-y-1 pl-4 text-sm">
            {previewLines(preview).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ),
        confirmLabel: 'Clean Up',
        variant: 'destructive',
        checkbox: {
          label: `Compact the database (frees about ${formatBytes(preview.database.freeBytes)})`,
          defaultChecked: preview.database.freeBytes > 0,
        },
      });
      if (!outcome.success) return;
      const report = await registry.runWorkspaceCleanup({
        compactDatabase: outcome.data?.checked ?? false,
      });
      if (report.compaction.status === 'failed') {
        toast.error('Could not compact the database', {
          description: `${reportSummary(report)} ${report.compaction.message}`,
        });
        return;
      }
      toast('Cleanup complete', { description: reportSummary(report) });
    } catch (error) {
      toast.error('Could not clean up', {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsCard>
      <SettingsRow
        label="Clean up workspace records"
        description={CARD_DESCRIPTION}
        control={
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => void cleanUp()}>
            {busy ? <Spinner size="sm" /> : null}
            Clean up…
          </Button>
        }
      />
    </SettingsCard>
  );
}

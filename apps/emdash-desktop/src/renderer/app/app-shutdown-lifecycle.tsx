import { Spinner, toast } from '@emdash/ui/react/primitives';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  flushBackupsWhenWindowLeaves,
  openFileStore,
} from '@core/features/editor/api/browser/open-file-store/open-file-store';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import type { ActiveSessionSummary } from '@core/primitives/desktop-host/api/host-contract';
import { log } from '@core/primitives/logging/browser/logger';
import { useMementoClient } from '@core/primitives/mementos/react';
import { modalStore } from '@core/primitives/modals/react/modal-store';
import { getDesktopWireClient } from '@renderer/lib/runtime/desktop-wire-client';

export function AppShutdownLifecycle() {
  const mementoClient = useMementoClient();
  const openUnsavedChangesModal = useOpenModal('quitUnsavedChangesModal');
  const openConfirmQuitModal = useOpenModal('confirmActionModal');
  const activeRequestId = useRef<string | null>(null);
  const shutdownStarted = useRef(false);
  const [shuttingDown, setShuttingDown] = useState(false);
  const [showOverlay, setShowOverlay] = useState(false);

  const runQuitGuards = useCallback(
    (requestId: string, summary: ActiveSessionSummary) =>
      resolveQuitGuards({
        requestId,
        summary,
        activeRequestId,
        dirtyCount: openFileStore.dirtyEntries().length,
        openUnsavedChangesModal,
        saveAllDirty: () => openFileStore.saveAllDirty(),
        discardAllDirty: () => openFileStore.discardAllDirty(),
        openConfirmQuitModal,
      }),
    [openConfirmQuitModal, openUnsavedChangesModal]
  );

  const handleConfirmationRequest = useCallback(
    async (requestId: string, summary: ActiveSessionSummary): Promise<void> => {
      activeRequestId.current = requestId;
      const confirmed = await runQuitGuards(requestId, summary);
      if (activeRequestId.current === requestId) activeRequestId.current = null;
      const client = await getDesktopWireClient();
      await client.host.resolveQuitConfirmation({ requestId, confirmed });
    },
    [runQuitGuards]
  );

  const handleShutdownStarted = useCallback(async (): Promise<void> => {
    if (shutdownStarted.current) return;
    shutdownStarted.current = true;
    setShuttingDown(true);
    const client = await getDesktopWireClient();
    try {
      await mementoClient.flush();
    } catch (error) {
      log.error('Failed to flush mementos during shutdown:', error);
    } finally {
      await client.host.ackShutdownFlush();
    }
  }, [mementoClient]);

  // A restart or shutdown can end Emdash about a second after focus moves to Start.
  useEffect(() => flushBackupsWhenWindowLeaves(openFileStore, window, document), []);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void getDesktopWireClient().then(async (client) => {
      const nextUnsubscribe = await client.host.events.subscribe(undefined, {
        onEvent: (event) => {
          if (event.type === 'quit-confirmation-requested') {
            void handleConfirmationRequest(event.requestId, event.summary);
          } else if (event.type === 'quit-confirmation-cancelled') {
            if (activeRequestId.current !== event.requestId) return;
            activeRequestId.current = null;
            modalStore.dismissAll('passive');
          } else if (event.type === 'shutdown-started') {
            void handleShutdownStarted();
          } else if (event.type === 'flush-editor-backups') {
            void openFileStore.flushPendingBackups().then((written) => {
              if (event.reason === 'session-end') {
                log.info(`Session end: wrote ${written} pending editor backup(s)`);
              }
            });
          }
        },
        onGap: () => {
          log.warn('Host event stream gap during shutdown lifecycle');
        },
      });
      if (disposed) {
        nextUnsubscribe();
        return;
      }
      unsubscribe = nextUnsubscribe;
      await client.host.shutdownReady();
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [handleConfirmationRequest, handleShutdownStarted]);

  useEffect(() => {
    if (!shuttingDown) return;
    const timer = setTimeout(() => setShowOverlay(true), 500);
    return () => clearTimeout(timer);
  }, [shuttingDown]);

  return showOverlay ? <ShutdownOverlay /> : null;
}

type QuitModalOutcome<T> = { success: true; data: T } | { success: false };

export async function resolveQuitGuards(args: {
  requestId: string;
  summary: ActiveSessionSummary;
  activeRequestId: { current: string | null };
  dirtyCount: number;
  openUnsavedChangesModal(input: {
    count: number;
  }): Promise<QuitModalOutcome<'save-all' | 'discard'>>;
  saveAllDirty(): Promise<boolean>;
  discardAllDirty(): void;
  openConfirmQuitModal(input: {
    title: string;
    description: string;
    confirmLabel: string;
  }): Promise<QuitModalOutcome<unknown>>;
}): Promise<boolean> {
  let discardAfterConfirm = false;
  if (args.dirtyCount > 0) {
    const outcome = await args.openUnsavedChangesModal({ count: args.dirtyCount });
    if (!outcome.success || args.activeRequestId.current !== args.requestId) return false;

    try {
      if (outcome.data === 'save-all') {
        const allSaved = await args.saveAllDirty();
        if (!allSaved) {
          toast.error('Could not save all files', {
            description: 'Resolve any file conflicts and try quitting again.',
          });
          return false;
        }
      } else {
        discardAfterConfirm = true;
      }
    } catch (error) {
      log.error('Failed to resolve unsaved files before quit:', error);
      toast.error('Could not resolve unsaved files', {
        description: 'Your changes were kept. Try quitting again.',
      });
      return false;
    }
  }

  if (args.activeRequestId.current !== args.requestId) return false;
  const confirmation = await args.openConfirmQuitModal({
    title: 'Quit Emdash?',
    description: describeShutdownImpact(args.summary),
    confirmLabel: 'Quit',
  });
  if (!confirmation.success || args.activeRequestId.current !== args.requestId) return false;
  if (discardAfterConfirm) args.discardAllDirty();
  return true;
}

function ShutdownOverlay() {
  const overlay = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const blockInput = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('keydown', blockInput, true);
    overlay.current?.focus();
    return () => window.removeEventListener('keydown', blockInput, true);
  }, []);

  return (
    <div
      ref={overlay}
      role="alertdialog"
      aria-modal="true"
      aria-label="Shutting down Emdash"
      tabIndex={-1}
      className="fixed inset-0 z-9999 flex items-center justify-center bg-background/95"
    >
      <div className="flex flex-col items-center gap-3">
        <Spinner />
        <p className="text-muted-foreground text-sm">
          Shutting down — stopping sessions and saving state…
        </p>
      </div>
    </div>
  );
}

function describeShutdownImpact(summary: ActiveSessionSummary): string {
  const localAgents = summary.acpSessions + summary.localTuiSessions;
  const impacts: string[] = [];
  if (localAgents > 0) {
    impacts.push(`${localAgents} running agent ${localAgents === 1 ? 'session' : 'sessions'}`);
  }
  if (summary.terminals > 0) {
    impacts.push(`${summary.terminals} ${summary.terminals === 1 ? 'terminal' : 'terminals'}`);
  }

  const stopped =
    impacts.length > 0
      ? `${summary.incomplete ? 'At least ' : ''}${impacts.join(' and ')} may be stopped.`
      : summary.incomplete
        ? 'Running agent sessions and terminals may be stopped.'
        : 'Background services and automations will stop.';
  const remote =
    summary.remoteSessions > 0
      ? ` ${summary.incomplete ? 'At least ' : ''}${summary.remoteSessions} remote ${summary.remoteSessions === 1 ? 'session' : 'sessions'} will keep running.`
      : '';
  return `${stopped}${remote}`;
}

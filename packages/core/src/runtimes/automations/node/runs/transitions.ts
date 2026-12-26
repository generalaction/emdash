import type { HostFileRef } from '#primitives/path/api';
import type { AutomationRunConfigSnapshot } from '../../api/deployment';
import type {
  AutomationRun,
  AutomationRunError,
  AutomationRunId,
  AutomationRunStatus,
} from '../../api/run';
import type { AutomationRunStore } from '../persistence/run-store';

export type OnRunChanged = (run: AutomationRun) => void;

export const INTERRUPTED_BY_RESTART = 'interrupted_by_restart';

export class AutomationRunTransitions {
  private readonly runStore: AutomationRunStore;
  private readonly onRunChanged: OnRunChanged | undefined;

  constructor(options: { runStore: AutomationRunStore; onRunChanged?: OnRunChanged }) {
    this.runStore = options.runStore;
    this.onRunChanged = options.onRunChanged;
  }

  markQueued(runId: AutomationRunId): AutomationRun | null {
    return this.transition(runId, ['scheduled'], { status: 'queued' });
  }

  /**
   * Claims a queued run with the configuration it will execute. The snapshot is written in
   * the same store transition as the claim, so a run uses one deployment revision throughout.
   */
  claimQueued(
    runId: AutomationRunId,
    startedAt: number,
    configSnapshot: AutomationRunConfigSnapshot
  ): AutomationRun | null {
    return this.transition(runId, ['queued'], {
      status: 'provisioning_workspace',
      startedAt,
      configSnapshot,
    });
  }

  markStartingSession(
    runId: AutomationRunId,
    provisioned: { workspace: HostFileRef; branchName: string | null }
  ): AutomationRun | null {
    return this.transition(runId, ['provisioning_workspace'], {
      status: 'starting_session',
      workspace: provisioned.workspace,
      branchName: provisioned.branchName,
    });
  }

  markDone(
    runId: AutomationRunId,
    session: { conversationId: string; sessionId: string | null },
    finishedAt: number
  ): AutomationRun | null {
    return this.transition(runId, ['starting_session'], {
      status: 'done',
      conversationId: session.conversationId,
      sessionId: session.sessionId,
      finishedAt,
    });
  }

  markFailed(
    runId: AutomationRunId,
    error: AutomationRunError,
    finishedAt: number
  ): AutomationRun | null {
    return this.transition(
      runId,
      ['scheduled', 'queued', 'provisioning_workspace', 'starting_session'],
      {
        status: 'failed',
        error,
        finishedAt,
      }
    );
  }

  markSkipped(
    runId: AutomationRunId,
    error: AutomationRunError,
    finishedAt: number
  ): AutomationRun | null {
    return this.transition(runId, ['scheduled', 'queued'], {
      status: 'skipped',
      error,
      finishedAt,
    });
  }

  markCancelled(runId: AutomationRunId, finishedAt: number): AutomationRun | null {
    return this.transition(runId, ['queued', 'provisioning_workspace', 'starting_session'], {
      status: 'cancelled',
      finishedAt,
    });
  }

  markInterrupted(run: AutomationRun, finishedAt: number): AutomationRun | null {
    switch (run.status) {
      case 'provisioning_workspace': {
        return this.transition(run.id, ['provisioning_workspace'], {
          status: 'failed',
          error: { step: 'provision_workspace', code: INTERRUPTED_BY_RESTART },
          finishedAt,
        });
      }
      case 'starting_session': {
        return this.transition(run.id, ['starting_session'], {
          status: 'failed',
          error: { step: 'start_session', code: INTERRUPTED_BY_RESTART },
          finishedAt,
        });
      }
      default:
        throw new TypeError(
          `Run ${run.id} is not in-flight and cannot be interrupted: ${run.status}`
        );
    }
  }

  private transition(
    runId: AutomationRunId,
    from: AutomationRunStatus[],
    patch: Partial<Omit<AutomationRun, 'id' | 'automationId' | 'seq'>> &
      Pick<AutomationRun, 'status'>
  ): AutomationRun | null {
    const run = this.runStore.transitionRun(runId, from, patch);
    if (run) this.onRunChanged?.(run);
    return run;
  }
}

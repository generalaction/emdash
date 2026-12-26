import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { SessionSummary } from '@emdash/core/runtimes/acp/api';
import type { TuiAgentState, TuiSessionState } from '@emdash/core/runtimes/tui-agents/api';
import { describe, expect, it } from 'vitest';
import type { AutomationRun } from '@core/features/automations/api/automation-run';
import type { AgentStatus } from '@core/primitives/agents/api';
import type { Automation } from '@core/primitives/automations/api';
import {
  acpAgentStatus,
  getActivityStatus,
  resolveActivityItemStatus,
  tuiAgentStatus,
  type ActivityItem,
} from './ActivityView';

describe('ActivityView', () => {
  describe('getActivityStatus', () => {
    it('prioritizes failed run status or agent error', () => {
      expect(getActivityStatus('failed', null)).toBe('failed');
      expect(getActivityStatus('failed', 'working')).toBe('failed');
      expect(getActivityStatus('done', 'error')).toBe('failed');
    });

    it('identifies awaiting-input when agent requires attention', () => {
      expect(getActivityStatus('done', 'awaiting-input')).toBe('awaiting-input');
      expect(getActivityStatus('starting_session', 'awaiting-input')).toBe('awaiting-input');
    });

    it('treats provisioning, starting session, or active agent as working', () => {
      expect(getActivityStatus('provisioning_workspace', null)).toBe('working');
      expect(getActivityStatus('starting_session', null)).toBe('working');
      expect(getActivityStatus('done', 'working')).toBe('working');
    });

    it('does not treat unknown agent status on unadopted done runs as proof of completion', () => {
      expect(getActivityStatus('done', null)).toBe('working');
      expect(getActivityStatus('done', null, { hasTask: false, hasLoadedSessions: false })).toBe(
        'working'
      );
    });

    it('returns done when agent completed, task is adopted, or no session is left', () => {
      expect(getActivityStatus('done', 'completed')).toBe('done');
      expect(getActivityStatus('done', 'idle')).toBe('done');
      expect(getActivityStatus('done', null, { hasTask: true })).toBe('done');
      expect(getActivityStatus('done', null, { hasLoadedSessions: true })).toBe('done');
    });

    it('preserves queued, cancelled, and skipped statuses', () => {
      expect(getActivityStatus('queued', null)).toBe('queued');
      expect(getActivityStatus('cancelled', null)).toBe('cancelled');
      expect(getActivityStatus('skipped', null)).toBe('skipped');
    });
  });

  describe('open sessions', () => {
    const item: ActivityItem = {
      run: fakeRun('run-1', 1000, 2000, 'conv-1'),
      automation: fakeAutomation('auto-1', 'Nightly build'),
      projectId: 'proj-1',
    };
    const unadopted = () => ({ taskId: null, taskStore: undefined, agentStatus: null });
    const statusFor = (agentStatus: AgentStatus | null) =>
      resolveActivityItemStatus(
        item,
        new Map(agentStatus ? [['conv-1', agentStatus]] : []),
        new Set(['proj-1']),
        unadopted
      ).status;

    it('renders a settled ACP turn as done while the session stays open', () => {
      expect(statusFor(acpAgentStatus(acpSession({ lastStopReason: 'end_turn' })))).toBe('done');
      expect(statusFor(acpAgentStatus(acpSession()))).toBe('done');
    });

    it('derives busy, blocked, and failed ACP turns', () => {
      expect(acpAgentStatus(acpSession({ lifecycle: 'working' }))).toBe('working');
      expect(acpAgentStatus(acpSession({ queuedPromptCount: 1 }))).toBe('working');
      expect(acpAgentStatus(acpSession({ pendingPermissionCount: 1 }))).toBe('awaiting-input');
      expect(acpAgentStatus(acpSession({ lastTurnErrored: true }))).toBe('error');
    });

    it('renders a settled PTY turn as done while the process keeps running', () => {
      const running = tuiSession('running');
      expect(statusFor(tuiAgentStatus(running, tuiState('completed')))).toBe('done');
      expect(statusFor(tuiAgentStatus(running, tuiState('idle')))).toBe('done');
    });

    it('treats a running PTY with no reported state as working', () => {
      expect(statusFor(tuiAgentStatus(tuiSession('running'), undefined))).toBe('working');
      expect(statusFor(tuiAgentStatus(tuiSession('exited'), undefined))).toBe('done');
    });

    it('follows a run from provisioning to working, completed, and failed', () => {
      const at = (status: AutomationRun['status'], agentStatus: AgentStatus | null) =>
        getActivityStatus(status, agentStatus, { hasLoadedSessions: true });
      expect([
        at('provisioning_workspace', null),
        at('done', 'working'),
        at('done', 'completed'),
        at('done', 'error'),
      ]).toEqual(['working', 'working', 'done', 'failed']);
    });

    it("prefers the run's conversation over the task-wide status", () => {
      const resolved = resolveActivityItemStatus(
        item,
        new Map([['conv-1', 'completed' as const]]),
        new Set(['proj-1']),
        () => ({ taskId: 'task-1', taskStore: undefined, agentStatus: 'working' as const })
      );
      expect(resolved.status).toBe('done');
    });
  });

  describe('ActivityItem sorting', () => {
    it('sorts activity items by timestamp descending', () => {
      const items: ActivityItem[] = [
        {
          run: fakeRun('run-1', 1000, 2000),
          automation: fakeAutomation('auto-1', 'Nightly build'),
          projectId: 'proj-1',
        },
        {
          run: fakeRun('run-2', 5000, 6000),
          automation: fakeAutomation('auto-2', 'PR review'),
          projectId: 'proj-2',
        },
        {
          run: fakeRun('run-3', 3000, null),
          automation: fakeAutomation('auto-1', 'Nightly build'),
          projectId: 'proj-1',
        },
      ];

      items.sort((a, b) => {
        const timeA = a.run.startedAt ?? a.run.finishedAt ?? a.run.scheduledAt ?? 0;
        const timeB = b.run.startedAt ?? b.run.finishedAt ?? b.run.scheduledAt ?? 0;
        return timeB - timeA;
      });

      expect(items.map((i) => i.run.id)).toEqual(['run-2', 'run-3', 'run-1']);
    });
  });
});

function fakeAutomation(id: string, name: string): Automation {
  return {
    id,
    name,
    enabled: true,
    projectId: 'proj-1',
    revision: 1,
    createdAt: 0,
    updatedAt: 0,
  };
}

function fakeRun(
  id: string,
  startedAt: number | null,
  finishedAt: number | null,
  conversationId: string | null = null
): AutomationRun {
  return {
    id,
    seq: 1,
    automationId: 'auto-1',
    status: 'done',
    triggerKind: 'manual',
    configSnapshot: {
      name: 'Task',
      schedule: { expr: '0 9 * * *', tz: 'UTC' },
      agent: { type: 'acp', start: { providerId: 'claude', initialQueue: [] } },
      workspace: {
        kind: 'worktree',
        repository: {
          host: LOCAL_HOST_REF,
          path: { root: { kind: 'posix' }, segments: ['repo'] },
        },
        worktreePoolPath: {
          root: { kind: 'posix' },
          segments: ['worktrees', 'repo-12345678'],
        },
        baseRemote: 'origin',
        preservePatterns: [],
        git: {
          kind: 'create-branch',
          fromBranch: { type: 'local', branch: 'main' },
          pushRemote: null,
        },
      },
    },
    generatedName: 'Run',
    scheduledAt: null,
    deadlineAt: null,
    startedAt,
    finishedAt,
    workspace: null,
    branchName: null,
    conversationId,
    sessionId: null,
    error: null,
  };
}

function acpSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    conversationId: 'conv-1',
    providerId: 'claude',
    lifecycle: 'ready',
    isGenerating: false,
    lastStopReason: null,
    lastTurnErrored: false,
    pendingPermissionCount: 0,
    backgroundAgentCount: 0,
    queuedPromptCount: 0,
    title: null,
    updatedAt: 0,
    ...overrides,
  };
}

function tuiSession(status: TuiSessionState['status']): TuiSessionState {
  return {
    conversationId: 'conv-1',
    sessionId: null,
    status,
    cols: 80,
    rows: 24,
    resume: null,
    startedAt: 0,
  };
}

function tuiState(status: TuiAgentState['status']): TuiAgentState {
  return { conversationId: 'conv-1', status, updatedAt: 0 };
}

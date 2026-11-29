import type { TranscriptItem } from '@/model';

export type SubagentSessionItem = Extract<TranscriptItem, { kind: 'subagent-session' }>;

type Presentation = {
  label: string;
  tone: 'running' | 'done' | 'failed' | 'stopped';
  working: boolean;
};

/** What the row says about the child's latest known state. */
export function subagentPresentation(item: SubagentSessionItem): Presentation {
  if (item.state === 'running') return { label: 'Running', tone: 'running', working: true };
  if (item.state === 'requires_action') {
    return { label: 'Needs input', tone: 'running', working: true };
  }
  // `unknown` keeps the last outcome as last known, but never claims current activity.
  switch (item.outcome) {
    case 'completed':
      return { label: 'Completed', tone: 'done', working: false };
    case 'cancelled':
      return { label: 'Stopped', tone: 'stopped', working: false };
    case 'failed':
      return { label: 'Failed', tone: 'failed', working: false };
    default:
      return item.state === 'idle'
        ? { label: 'Stopped', tone: 'stopped', working: false }
        : { label: 'Unknown', tone: 'stopped', working: false };
  }
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

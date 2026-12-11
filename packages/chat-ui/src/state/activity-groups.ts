import { subagentPresentation } from '@emdash/core/runtimes/acp/api/client';
import type { ActivityGroupItem, ChatItem, ToolNode, TranscriptTurn } from '@/model';

type ActivityItem = ChatItem | ActivityGroupItem;

export function isToolNode(item: ChatItem): item is ToolNode {
  return item.kind === 'tool-group' || 'toolCallId' in item;
}

function isSubagent(item: ChatItem): boolean {
  return (
    item.kind === 'subagent-session' ||
    item.kind === 'spawn-subagent-tool-call' ||
    item.kind === 'subagent'
  );
}

function hasActiveSubagent(item: ChatItem): boolean {
  if (item.kind === 'subagent-session') return subagentPresentation(item).working;
  if (item.kind === 'subagent') return item.phase === 'spawning' || item.phase === 'running';
  if (!isToolNode(item)) return false;
  return (
    (item.kind === 'spawn-subagent-tool-call' && item.status === 'running') ||
    (item.children?.some(hasActiveSubagent) ?? false)
  );
}

function hasSubagent(item: ChatItem): boolean {
  return isSubagent(item) || (isToolNode(item) && (item.children?.some(hasSubagent) ?? false));
}

function isRoutineActivity(item: ChatItem): boolean {
  if (item.kind === 'thinking') return true;
  if (isToolNode(item)) return item.kind !== 'create-plan-tool-call';
  return (
    item.kind === 'execute' ||
    item.kind === 'file-op' ||
    item.kind === 'diff' ||
    item.kind === 'tool'
  );
}

function isAssistantReply(item: ChatItem): boolean {
  return (
    item.kind === 'message' &&
    item.role === 'assistant' &&
    (!!item.text.trim() || !!item.attachments?.length)
  );
}

/** Fold routine work in order and leave the final reply and live subagents in the transcript. */
export function groupTurnActivity(turn: TranscriptTurn, active: boolean): ActivityItem[] {
  const items = turn.items;
  const result: ActivityItem[] = [];
  let work: ActivityItem[] = [];
  let hasTurnFold = false;
  let finalReply = items.length - 1;
  for (; finalReply >= 0; finalReply--) {
    if (isAssistantReply(items[finalReply])) break;
  }
  const foldTurn =
    !active &&
    finalReply >= 0 &&
    (turn.outcome === undefined || turn.outcome.kind === 'done') &&
    items.slice(0, finalReply).some((item) => isRoutineActivity(item) || isSubagent(item));
  const group = (
    kind: ActivityGroupItem['groupType'],
    members: ActivityItem[],
    live = false
  ): ActivityGroupItem => {
    // Anchor work groups on the first non-message member so absorbing a leading
    // assistant progress update on completion keeps the disclosure ID (and open state) stable.
    const anchor =
      kind === 'subagents'
        ? members[0]
        : (members.find((member) => member.kind !== 'message') ?? members[0]);
    return {
      kind: 'activity-group',
      id: `${turn.id}:${kind === 'turn' ? 'work' : kind}:${anchor.id}`,
      groupType: kind,
      ...(kind === 'turn' ? { durationMs: turn.durationMs } : {}),
      items: members,
      active: live,
    };
  };
  const flushWork = (withinTurn = false, live = false) => {
    if (work.length === 0) return;
    if (foldTurn && withinTurn) {
      result.push(group(hasTurnFold ? 'work' : 'turn', work));
      hasTurnFold = true;
    } else if (
      work.length === 1 &&
      work[0].kind !== 'activity-group' &&
      work[0].kind !== 'tool-group'
    ) {
      result.push(work[0]);
    } else {
      result.push(group('work', work, live));
    }
    work = [];
  };

  for (let i = 0; i < items.length;) {
    const item = items[i];
    const beforeReply = finalReply < 0 || i < finalReply;
    if (isSubagent(item)) {
      let end = i + 1;
      while (end < items.length && isSubagent(items[end])) end++;
      const batch = items.slice(i, end);
      const entry = batch.length === 1 ? item : group('subagents', batch);
      if (!active && beforeReply && !batch.some(hasActiveSubagent)) {
        work.push(entry);
      } else {
        flushWork(beforeReply);
        result.push(entry);
      }
      i = end;
      continue;
    }

    const surfacedSubagent =
      ((active || !beforeReply) && hasSubagent(item)) || hasActiveSubagent(item);
    const next = items[i + 1];
    const intermediateReply =
      foldTurn &&
      beforeReply &&
      item.kind === 'message' &&
      item.role === 'assistant' &&
      !item.attachments?.length &&
      !(next?.kind === 'message' && next.role === 'user');
    if ((isRoutineActivity(item) && !surfacedSubagent) || intermediateReply) {
      work.push(item);
    } else {
      flushWork(i <= finalReply);
      result.push(item);
    }
    i++;
  }

  flushWork(false, active);
  return result;
}

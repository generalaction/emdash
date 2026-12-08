/**
 * Item-level fold: NormalizedEvent -> TranscriptItem[].
 *
 * foldItem applies one NormalizedEvent to an existing item list and returns
 * the updated list. The fold materializes streaming ACP updates into concrete
 * turn-owned models: messages, thinking segments, tool-call items, and
 * deterministic tool groups.
 *
 * finalizeItems settles all in-progress states for a turn that has just been
 * committed (thinking done + durationMs, running tool/group -> done).
 *
 * Both functions are pure and allocation-efficient: only changed items are
 * replaced; unchanged items are returned by reference.
 */

import { SESSION_PLAN_ID } from '../models/plan';
import type {
  CreateFileToolCall,
  CreatePlanToolCall,
  ModifyFileToolCall,
  TranscriptItem,
  TranscriptMessage,
  TranscriptThinking,
  ToolCallItem,
  ToolGroup,
  ToolNode,
  ToolStatus,
} from '../models/turns';
import { makeDiffId, makePlanId, makeToolId } from './ids';
import type {
  NormalizedDiff,
  NormalizedEvent,
  NormalizedToolLocation,
  NormalizedToolStatus,
} from './normalized-event';
import { toolRunStatus, wrapToolRuns } from './tool-runs';

export type FoldEvent =
  | Exclude<NormalizedEvent, { kind: 'message' | 'thinking' }>
  | (Extract<NormalizedEvent, { kind: 'message' | 'thinking' }> & { itemId: string });

function mapToolStatus(status: NormalizedToolStatus | null | undefined): ToolStatus | undefined {
  switch (status) {
    case 'pending':
    case 'in_progress':
      return 'running';
    case 'completed':
      return 'done';
    case 'failed':
      return 'error';
    default:
      return undefined;
  }
}

function isToolCallItem(item: TranscriptItem): item is ToolCallItem {
  return item.kind.endsWith('-tool-call');
}

function isToolGroup(item: TranscriptItem): item is ToolGroup {
  return item.kind === 'tool-group';
}

function isSubagentKind(toolKind: string | null | undefined): boolean {
  return toolKind === 'subagent' || toolKind === 'task' || toolKind === 'agent';
}

function isSearchKind(toolKind: string | null | undefined): boolean {
  return toolKind === 'search' || toolKind === 'grep';
}

function searchQueryFromTitle(title: string): string {
  return title.replace(/^search\s+/i, '');
}

function isReadKind(toolKind: string | null | undefined): boolean {
  return toolKind === 'read' || toolKind === 'read_file';
}

function isEditKind(toolKind: string | null | undefined): boolean {
  return toolKind === 'edit' || toolKind === 'write' || toolKind === 'apply_patch';
}

function isExecuteKind(toolKind: string | null | undefined): boolean {
  return toolKind === 'execute' || toolKind === 'terminal' || toolKind === 'bash';
}

function isMcpToolKind(toolKind: string | null | undefined): boolean {
  return toolKind === 'mcp-tool' || toolKind === 'mcp_tool';
}

function isWebFetchKind(toolKind: string | null | undefined): boolean {
  return toolKind === 'web-fetch' || toolKind === 'web_fetch' || toolKind === 'fetch';
}

function compareSeq(a: { seq: number }, b: { seq: number }): number {
  return a.seq - b.seq;
}

function stripChildren<T extends ToolCallItem>(item: T): T {
  if (!item.children?.length) return item;
  const { children: _children, ...withoutChildren } = item;
  return withoutChildren as T;
}

function flattenItems(items: TranscriptItem[]): TranscriptItem[] {
  const flat: TranscriptItem[] = [];
  const visit = (item: TranscriptItem | ToolNode): void => {
    if (isToolGroup(item)) {
      for (const child of item.children) visit(child);
      return;
    }
    if (isToolCallItem(item)) {
      flat.push(stripChildren(item));
      for (const child of item.children ?? []) visit(child);
      return;
    }
    flat.push(item);
  };
  for (const item of items) visit(item);
  return flat.sort(compareSeq);
}

function maxSeq(items: TranscriptItem[]): number {
  return items.reduce((max, item) => Math.max(max, item.seq), -1);
}

function nextSeq(items: TranscriptItem[]): number {
  return maxSeq(items) + 1;
}

/**
 * Allocation-free equivalent of `maxSeq(flattenItems(items))`.
 * Visits every flattened item's `seq` (recursing into tool-group and tool-call children).
 */
function maxItemSeq(items: readonly (TranscriptItem | ToolNode)[]): number {
  let max = -1;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (isToolGroup(item)) {
      const childMax = maxItemSeq(item.children);
      if (childMax > max) max = childMax;
      continue;
    }
    if (item.seq > max) max = item.seq;
    if (isToolCallItem(item) && item.children?.length) {
      const childMax = maxItemSeq(item.children);
      if (childMax > max) max = childMax;
    }
  }
  return max;
}

function baseToolFields(
  id: string,
  seq: number,
  toolCallId: string,
  title: string,
  status: NormalizedToolStatus | null,
  parentToolCallId: string | undefined,
  inputSummary?: string,
  locations?: NormalizedToolLocation[]
): Omit<ToolCallItem, 'kind'> {
  return {
    id,
    seq,
    toolCallId,
    title,
    status: mapToolStatus(status) ?? 'running',
    ...(inputSummary !== undefined ? { inputSummary } : {}),
    ...(locations !== undefined ? { locations } : {}),
    ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
  };
}

export function createToolCallItem(params: {
  id: string;
  seq: number;
  toolCallId: string;
  title: string;
  toolKind: string | null;
  status: NormalizedToolStatus | null;
  parentToolCallId: string | undefined;
  inputSummary?: string;
  outputText?: string;
  terminalId?: string;
  locations?: NormalizedToolLocation[];
}): ToolCallItem {
  const base = baseToolFields(
    params.id,
    params.seq,
    params.toolCallId,
    params.title,
    params.status,
    params.parentToolCallId,
    params.inputSummary,
    params.locations
  );
  const { title, toolKind } = params;
  if (isSubagentKind(toolKind)) {
    return { kind: 'spawn-subagent-tool-call', ...base, name: title };
  }
  if (isSearchKind(toolKind)) {
    return { kind: 'search-tool-call', ...base, query: searchQueryFromTitle(title) };
  }
  if (isMcpToolKind(toolKind)) {
    return { kind: 'mcp-tool-call', ...base, tool: title };
  }
  if (isWebFetchKind(toolKind)) {
    return { kind: 'web-fetch-tool-call', ...base, url: title };
  }
  if (isReadKind(toolKind)) {
    return { kind: 'read-tool-call', ...base };
  }
  if (isExecuteKind(toolKind)) {
    return {
      kind: 'execute-tool-call',
      ...base,
      command: title,
      ...(params.outputText !== undefined ? { outputText: params.outputText } : {}),
      ...(params.terminalId !== undefined ? { terminalId: params.terminalId } : {}),
    };
  }
  return { kind: 'unknown-tool-call', ...base, toolKind, name: title };
}

function updateToolCallItem(
  item: ToolCallItem,
  patch: {
    title?: string | null;
    toolKind?: string | null;
    status?: NormalizedToolStatus | null;
    outputText?: string;
    terminalId?: string;
    inputSummary?: string;
    locations?: NormalizedToolLocation[];
  }
): ToolCallItem {
  const mapped = mapToolStatus(patch.status);
  const nextTitle = patch.title ?? item.title;
  const nextLocations = patch.locations ?? item.locations;
  const nextInputSummary = patch.inputSummary ?? item.inputSummary;

  if (patch.toolKind !== undefined && patch.toolKind !== null) {
    const reclassified = createToolCallItem({
      id: item.id,
      seq: item.seq,
      toolCallId: item.toolCallId,
      title: nextTitle,
      toolKind: patch.toolKind,
      status: patch.status ?? null,
      parentToolCallId: item.parentToolCallId,
      ...(nextInputSummary !== undefined ? { inputSummary: nextInputSummary } : {}),
      ...(patch.outputText !== undefined ? { outputText: patch.outputText } : {}),
      ...(patch.terminalId !== undefined ? { terminalId: patch.terminalId } : {}),
      ...(nextLocations !== undefined ? { locations: nextLocations } : {}),
    });
    if (reclassified.kind !== item.kind) {
      return {
        ...reclassified,
        status: mapped ?? item.status,
        ...(item.children?.length ? { children: item.children } : {}),
      };
    }
  }

  const common = {
    ...item,
    ...(mapped !== undefined ? { status: mapped } : {}),
    ...(patch.title !== undefined && patch.title !== null ? { title: patch.title } : {}),
    ...(patch.inputSummary !== undefined ? { inputSummary: patch.inputSummary } : {}),
    ...(patch.locations !== undefined ? { locations: patch.locations } : {}),
  };
  switch (item.kind) {
    case 'execute-tool-call':
      return {
        ...common,
        ...(patch.title !== undefined && patch.title !== null ? { command: nextTitle } : {}),
        ...(patch.outputText !== undefined ? { outputText: patch.outputText } : {}),
        ...(patch.terminalId !== undefined ? { terminalId: patch.terminalId } : {}),
      };
    case 'read-tool-call':
      return common;
    case 'create-file-tool-call':
      return common;
    case 'modify-file-tool-call':
      return common;
    case 'delete-file-tool-call':
      return common;
    case 'search-tool-call':
      return {
        ...common,
        ...(patch.title !== undefined && patch.title !== null
          ? { query: searchQueryFromTitle(nextTitle) }
          : {}),
      };
    case 'mcp-tool-call':
      return {
        ...common,
        ...(patch.title !== undefined && patch.title !== null ? { tool: nextTitle } : {}),
      };
    case 'web-fetch-tool-call':
      return {
        ...common,
        ...(patch.title !== undefined && patch.title !== null ? { pageTitle: nextTitle } : {}),
      };
    case 'spawn-subagent-tool-call': {
      if (item.outcome === 'cancelled') {
        if (mapped === 'done') {
          const { outcome: _cleared, ...base } = item;
          return {
            ...base,
            status: 'done',
            ...(patch.title !== undefined && patch.title !== null
              ? { title: patch.title, name: nextTitle }
              : {}),
            ...(patch.inputSummary !== undefined ? { inputSummary: patch.inputSummary } : {}),
            ...(patch.locations !== undefined ? { locations: patch.locations } : {}),
          };
        }
        return {
          ...item,
          status: 'error',
          outcome: 'cancelled',
          ...(patch.title !== undefined && patch.title !== null
            ? { title: patch.title, name: nextTitle }
            : {}),
          ...(patch.inputSummary !== undefined ? { inputSummary: patch.inputSummary } : {}),
          ...(patch.locations !== undefined ? { locations: patch.locations } : {}),
        };
      }
      return {
        ...common,
        ...(patch.title !== undefined && patch.title !== null ? { name: nextTitle } : {}),
      };
    }
    case 'create-plan-tool-call':
      return common;
    case 'unknown-tool-call':
      return {
        ...common,
        ...(patch.toolKind !== undefined ? { toolKind: patch.toolKind } : {}),
        ...(patch.title !== undefined && patch.title !== null ? { name: nextTitle } : {}),
      };
  }
}

function upsertToolCallItem(items: TranscriptItem[], next: ToolCallItem): TranscriptItem[] {
  const idx = items.findIndex((item) => isToolCallItem(item) && item.id === next.id);
  if (idx >= 0) return items.map((item, i) => (i === idx ? next : item));
  return [...items, next];
}

function upsertSpecialEvent(
  items: TranscriptItem[],
  event: Extract<NormalizedEvent, { kind: 'subagent' | 'search' | 'mcp_tool' | 'web_fetch' }>,
  turnId: string
): TranscriptItem[] {
  const id = makeToolId(turnId, event.toolCallId);
  const existing = items.find(
    (item): item is ToolCallItem => isToolCallItem(item) && item.id === id
  );
  const seq = existing?.seq ?? nextSeq(items);
  const parentToolCallId = event.parentToolCallId ?? undefined;
  const existingCancelledOutcome =
    existing?.kind === 'spawn-subagent-tool-call' && existing.outcome === 'cancelled';
  const clearsCancelledOutcome =
    event.kind === 'subagent' && (event.agentId !== undefined || event.status === 'completed');
  const mapped =
    existingCancelledOutcome && !clearsCancelledOutcome
      ? 'error'
      : (mapToolStatus(event.status) ??
        (event.kind === 'subagent' && existingCancelledOutcome && event.agentId !== undefined
          ? 'running'
          : existing?.status) ??
        'running');

  let next: ToolCallItem;
  switch (event.kind) {
    case 'subagent':
      next = {
        kind: 'spawn-subagent-tool-call',
        id,
        seq,
        toolCallId: event.toolCallId,
        title: event.title,
        name: event.title,
        status: mapped,
        ...(event.inputSummary !== undefined ? { inputSummary: event.inputSummary } : {}),
        ...(event.background !== undefined ? { background: event.background } : {}),
        ...(event.agentId !== undefined ? { agentId: event.agentId } : {}),
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
      };
      break;
    case 'search':
      next = {
        kind: 'search-tool-call',
        id,
        seq,
        toolCallId: event.toolCallId,
        title: event.query,
        query: event.query,
        status: mapped,
        ...(event.matchCount !== undefined ? { matchCount: event.matchCount } : {}),
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
      };
      break;
    case 'mcp_tool':
      next = {
        kind: 'mcp-tool-call',
        id,
        seq,
        toolCallId: event.toolCallId,
        title: event.tool,
        tool: event.tool,
        status: mapped,
        ...(event.server !== undefined ? { server: event.server } : {}),
        ...(event.inputSummary !== undefined ? { inputSummary: event.inputSummary } : {}),
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
      };
      break;
    case 'web_fetch':
      next = {
        kind: 'web-fetch-tool-call',
        id,
        seq,
        toolCallId: event.toolCallId,
        title: event.title ?? event.url,
        url: event.url,
        status: mapped,
        ...(event.title !== undefined ? { pageTitle: event.title } : {}),
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
      };
      break;
  }

  const mergedBase =
    existingCancelledOutcome && clearsCancelledOutcome
      ? (({ outcome: _cleared, ...rest }) => rest)(existing)
      : existing;
  return buildTree(upsertToolCallItem(items, { ...mergedBase, ...next }), turnId);
}

function replaceFileOperations(
  items: TranscriptItem[],
  toolId: string,
  toolCallId: string,
  title: string,
  parentToolCallId: string | undefined,
  diffs: NormalizedDiff[],
  status: NormalizedToolStatus | null | undefined
): TranscriptItem[] {
  const desiredIds = new Set(diffs.map((diff) => makeDiffId(toolId, diff.path)));
  let result = items.filter((item) => {
    switch (item.kind) {
      case 'create-file-tool-call':
      case 'modify-file-tool-call':
      case 'delete-file-tool-call':
        return item.toolCallId !== toolCallId || desiredIds.has(item.id);
      default:
        return true;
    }
  });
  for (const d of diffs) {
    const id = makeDiffId(toolId, d.path);
    const mapped = mapToolStatus(status);
    const idx = result.findIndex((it) => isToolCallItem(it) && it.id === id);
    const base = {
      id,
      seq: nextSeq(result),
      toolCallId,
      title,
      path: d.path,
      status: mapped ?? 'running',
      ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
    };
    if (idx >= 0) {
      const existing = result[idx] as ToolCallItem;
      const updated: ToolCallItem =
        d.oldText === null
          ? ({
              ...existing,
              kind: 'create-file-tool-call',
              content: d.newText,
              path: d.path,
              title,
              toolCallId,
              ...(mapped !== undefined ? { status: mapped } : {}),
              ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
            } satisfies CreateFileToolCall)
          : ({
              ...existing,
              kind: 'modify-file-tool-call',
              oldText: d.oldText,
              newText: d.newText,
              path: d.path,
              title,
              toolCallId,
              ...(mapped !== undefined ? { status: mapped } : {}),
              ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
            } satisfies ModifyFileToolCall);
      result = result.map((it, i) => (i === idx ? updated : it));
    } else if (d.oldText === null) {
      result = [
        ...result,
        {
          kind: 'create-file-tool-call',
          ...base,
          content: d.newText,
        } satisfies CreateFileToolCall,
      ];
    } else {
      result = [
        ...result,
        {
          kind: 'modify-file-tool-call',
          ...base,
          oldText: d.oldText,
          newText: d.newText,
        } satisfies ModifyFileToolCall,
      ];
    }
  }
  return result;
}

function updateFileOperationStatuses(
  items: TranscriptItem[],
  toolCallId: string,
  status: NormalizedToolStatus | null | undefined
): TranscriptItem[] {
  const mapped = mapToolStatus(status);
  if (mapped === undefined) return items;
  return items.map((item): TranscriptItem => {
    switch (item.kind) {
      case 'create-file-tool-call':
      case 'modify-file-tool-call':
      case 'delete-file-tool-call':
        return item.toolCallId === toolCallId ? { ...item, status: mapped } : item;
      default:
        return item;
    }
  });
}

function hasFileOperationsForToolCall(items: TranscriptItem[], toolCallId: string): boolean {
  return items.some((item) => {
    switch (item.kind) {
      case 'create-file-tool-call':
      case 'modify-file-tool-call':
      case 'delete-file-tool-call':
        return item.toolCallId === toolCallId;
      default:
        return false;
    }
  });
}

function planStatus(entries: Extract<NormalizedEvent, { kind: 'plan' }>['entries']): ToolStatus {
  return entries.some((entry) => entry.status === 'in_progress') ? 'running' : 'done';
}

function upsertPlanToolCall(
  items: TranscriptItem[],
  turnId: string,
  event: Extract<NormalizedEvent, { kind: 'plan' }>
): TranscriptItem[] {
  const id = makePlanId(turnId);
  const idx = items.findIndex((it) => it.kind === 'create-plan-tool-call' && it.id === id);
  const next: CreatePlanToolCall = {
    kind: 'create-plan-tool-call',
    id,
    seq: idx >= 0 ? items[idx].seq : nextSeq(items),
    toolCallId: id,
    title: 'Plan updated',
    status: planStatus(event.entries),
    planId: SESSION_PLAN_ID,
  };
  if (idx >= 0) {
    const existing = items[idx] as CreatePlanToolCall;
    return items.map((item, i) =>
      i === idx
        ? {
            ...existing,
            status: next.status,
            title: next.title,
            planId: next.planId,
          }
        : item
    );
  }
  return [...items, next];
}

function treeHasFileOperationsForToolCall(
  items: readonly (TranscriptItem | ToolNode)[],
  toolCallId: string
): boolean {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    switch (item.kind) {
      case 'create-file-tool-call':
      case 'modify-file-tool-call':
      case 'delete-file-tool-call':
        if (item.toolCallId === toolCallId) return true;
        if (item.children?.length && treeHasFileOperationsForToolCall(item.children, toolCallId)) {
          return true;
        }
        break;
      case 'tool-group':
        if (treeHasFileOperationsForToolCall(item.children, toolCallId)) return true;
        break;
      default:
        if (
          isToolCallItem(item) &&
          item.children?.length &&
          treeHasFileOperationsForToolCall(item.children, toolCallId)
        ) {
          return true;
        }
        break;
    }
  }
  return false;
}

type ToolPatch = Parameters<typeof updateToolCallItem>[1];

/**
 * Fast-path in-place update for an existing tool call when its `kind` does not change.
 * Returns the updated item array on hit, or `null` when the tool call is missing or
 * reclassified (caller falls back to full `flattenItems` + `buildTree`).
 */
function patchToolCallInNodes<T extends TranscriptItem | ToolNode>(
  nodes: readonly T[],
  toolId: string,
  patch: ToolPatch
): T[] | null {
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i];
    if (isToolGroup(node)) {
      const updatedChildren = patchToolCallInNodes(node.children, toolId, patch);
      if (updatedChildren === null) continue;
      const next = nodes.slice();
      next[i] = {
        ...node,
        children: updatedChildren,
        status: toolRunStatus(updatedChildren),
      } as T;
      return next;
    }
    if (isToolCallItem(node)) {
      if (node.id === toolId) {
        const updated = updateToolCallItem(node, patch);
        if (updated.kind !== node.kind) return null;
        const next = nodes.slice();
        next[i] = updated as T;
        return next;
      }
      if (node.children?.length) {
        const updatedChildren = patchToolCallInNodes(node.children, toolId, patch);
        if (updatedChildren !== null) {
          const next = nodes.slice();
          next[i] = { ...node, children: updatedChildren } as T;
          return next;
        }
      }
    }
  }
  return null;
}

function buildTree(flatItems: TranscriptItem[], turnId: string): TranscriptItem[] {
  const toolById = new Map<string, ToolCallItem>();
  const childrenByParent = new Map<string, ToolCallItem[]>();
  const topLevel: TranscriptItem[] = [];

  for (const item of flatItems) {
    if (isToolCallItem(item)) {
      toolById.set(item.id, stripChildren(item));
    }
  }

  for (const item of flatItems) {
    if (!isToolCallItem(item)) {
      topLevel.push(item);
      continue;
    }

    const parentItemId =
      item.parentToolCallId !== undefined ? makeToolId(turnId, item.parentToolCallId) : undefined;
    if (parentItemId !== undefined && toolById.has(parentItemId)) {
      const children = childrenByParent.get(parentItemId) ?? [];
      children.push(stripChildren(item));
      childrenByParent.set(parentItemId, children);
    } else {
      topLevel.push(stripChildren(item));
    }
  }

  const attachChildren = (item: ToolCallItem): ToolCallItem => {
    const rawChildren = childrenByParent.get(item.id);
    if (!rawChildren?.length) return stripChildren(item);

    const children = wrapToolRuns(rawChildren.map(attachChildren).sort(compareSeq)) as ToolNode[];
    return { ...stripChildren(item), children };
  };

  const attached = topLevel.map((item): TranscriptItem =>
    isToolCallItem(item) ? attachChildren(item) : item
  );

  return wrapToolRuns(attached.sort(compareSeq)) as TranscriptItem[];
}

/**
 * Apply one NormalizedEvent to a turn's item list, returning an updated list.
 * The turnId is used for id synthesis — all item ids are scoped to the turn.
 *
 * Content identity and finalization are resolved by the reducer before folding.
 * Updating tool/plan state does not imply that foreground reasoning has ended.
 */
export function foldItem(
  items: TranscriptItem[],
  event: FoldEvent,
  turnId: string,
  at: number
): TranscriptItem[] {
  switch (event.kind) {
    case 'notification': {
      const seq = maxItemSeq(items) + 1;
      return [...items, { ...event, id: `${turnId}:notification:${seq}`, seq }];
    }
    case 'message': {
      // Messages are never tool calls, never inside tool-groups, and never tool children.
      // Scan from the tail so streaming chunk appends hit in O(1) without tree rebuilds.
      const id = event.itemId;
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const candidate = items[i];
        if (candidate.kind === 'message' && candidate.id === id) {
          const updated: TranscriptMessage = {
            ...candidate,
            text: candidate.text + event.text,
            ...(event.attachments?.length
              ? { attachments: [...(candidate.attachments ?? []), ...event.attachments] }
              : {}),
          };
          const next = items.slice();
          next[i] = updated;
          return next;
        }
      }
      // New message sits strictly at the tail with seq > maxItemSeq(items).
      const newMsg: TranscriptMessage = {
        kind: 'message',
        id,
        seq: maxItemSeq(items) + 1,
        role: event.role,
        text: event.text,
        ...(event.promptId ? { promptId: event.promptId } : {}),
        ...(event.attachments?.length ? { attachments: event.attachments } : {}),
      };
      return [...items, newMsg];
    }

    case 'thinking': {
      // Thinking items are never tool calls, never inside tool-groups, and never tool children.
      const id = event.itemId;
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const candidate = items[i];
        if (
          candidate.kind === 'thinking' &&
          candidate.id === id &&
          candidate.status === 'thinking'
        ) {
          const next = items.slice();
          next[i] = { ...candidate, text: candidate.text + event.text };
          return next;
        }
      }
      const newThinking: TranscriptThinking = {
        kind: 'thinking',
        id,
        seq: maxItemSeq(items) + 1,
        segmentId: event.itemId,
        text: event.text,
        status: 'thinking',
        startedAt: at,
      };
      return [...items, newThinking];
    }

    case 'tool_call': {
      const toolId = makeToolId(turnId, event.toolCallId);
      const parentToolCallId = event.parentToolCallId ?? undefined;
      const base = flattenItems(items);
      const existing = base.find((item) => isToolCallItem(item) && item.id === toolId);
      if (event.diffs.length > 0) {
        const next = replaceFileOperations(
          base,
          toolId,
          event.toolCallId,
          event.title,
          parentToolCallId,
          event.diffs,
          event.status
        );
        return buildTree(next, turnId);
      }

      if (isEditKind(event.toolKind)) return items;

      const tool = createToolCallItem({
        id: toolId,
        seq: existing?.seq ?? nextSeq(base),
        toolCallId: event.toolCallId,
        title: event.title,
        toolKind: event.toolKind,
        status: event.status,
        parentToolCallId,
        ...(event.inputSummary !== undefined ? { inputSummary: event.inputSummary } : {}),
        ...(event.outputText !== undefined ? { outputText: event.outputText } : {}),
        ...(event.terminalId !== undefined ? { terminalId: event.terminalId } : {}),
        ...(event.locations.length > 0 ? { locations: event.locations } : {}),
      });
      const next = upsertToolCallItem(base, tool);
      return buildTree(next, turnId);
    }

    case 'tool_update': {
      const toolId = makeToolId(turnId, event.toolCallId);
      const parentToolCallId = event.parentToolCallId ?? undefined;
      if (
        event.diffs === undefined &&
        (mapToolStatus(event.status) === undefined ||
          !treeHasFileOperationsForToolCall(items, event.toolCallId))
      ) {
        const patch: ToolPatch = {
          ...(event.title !== undefined ? { title: event.title } : {}),
          ...(event.toolKind !== undefined ? { toolKind: event.toolKind } : {}),
          ...(event.status !== undefined ? { status: event.status } : {}),
          ...(event.outputText !== undefined ? { outputText: event.outputText } : {}),
          ...(event.terminalId !== undefined ? { terminalId: event.terminalId } : {}),
          ...(event.inputSummary !== undefined ? { inputSummary: event.inputSummary } : {}),
          ...(event.locations !== undefined ? { locations: event.locations } : {}),
        };
        const patched = patchToolCallInNodes(items, toolId, patch);
        if (patched !== null) return patched;
      }

      let base = flattenItems(items);
      const hadFileOperations = hasFileOperationsForToolCall(base, event.toolCallId);
      if (event.diffs !== undefined) {
        base = replaceFileOperations(
          base,
          toolId,
          event.toolCallId,
          event.title ?? 'Edit file',
          parentToolCallId,
          event.diffs,
          event.status
        );
        if (event.diffs.length > 0) return buildTree(base, turnId);
        if (hadFileOperations) return buildTree(base, turnId);
      }

      const idx = base.findIndex((it) => isToolCallItem(it) && it.id === toolId);
      let next: TranscriptItem[];
      if (idx >= 0) {
        const tool = base[idx] as ToolCallItem;
        const updated = updateToolCallItem(tool, {
          ...(event.title !== undefined ? { title: event.title } : {}),
          ...(event.toolKind !== undefined ? { toolKind: event.toolKind } : {}),
          ...(event.status !== undefined ? { status: event.status } : {}),
          ...(event.outputText !== undefined ? { outputText: event.outputText } : {}),
          ...(event.terminalId !== undefined ? { terminalId: event.terminalId } : {}),
          ...(event.inputSummary !== undefined ? { inputSummary: event.inputSummary } : {}),
          ...(event.locations !== undefined ? { locations: event.locations } : {}),
        });
        next = base.map((it, i) => (i === idx ? updated : it));
      } else if (hasFileOperationsForToolCall(base, event.toolCallId)) {
        next = base;
      } else if (isEditKind(event.toolKind)) {
        next = base;
      } else {
        next = upsertToolCallItem(
          base,
          createToolCallItem({
            id: toolId,
            seq: nextSeq(base),
            toolCallId: event.toolCallId,
            title: event.title ?? 'unknown',
            toolKind: event.toolKind ?? null,
            status: event.status ?? null,
            parentToolCallId,
            ...(event.inputSummary !== undefined ? { inputSummary: event.inputSummary } : {}),
            ...(event.outputText !== undefined ? { outputText: event.outputText } : {}),
            ...(event.terminalId !== undefined ? { terminalId: event.terminalId } : {}),
            ...(event.locations !== undefined ? { locations: event.locations } : {}),
          })
        );
      }

      next = updateFileOperationStatuses(next, event.toolCallId, event.status);
      return buildTree(next, turnId);
    }

    case 'subagent':
    case 'search':
    case 'mcp_tool':
    case 'web_fetch': {
      const base = flattenItems(items);
      return upsertSpecialEvent(base, event, turnId);
    }

    case 'plan': {
      const base = flattenItems(items);
      return buildTree(upsertPlanToolCall(base, turnId, event), turnId);
    }

    case 'ignored':
    // Session-config / meta variants never reach foldItem (router intercepts them),
    // but the extended NormalizedEvent union requires a total switch.
    default:
      return items;
  }
}

/**
 * Settle all in-progress states for a committed turn.
 *
 * - thinking status 'thinking' → 'done' + computed durationMs
 * - foreground tool status 'running' → 'done'; background subtrees retain live status
 *
 * Input must be plain objects (not Solid/MobX proxies).
 */
export function finalizeItems(
  items: TranscriptItem[],
  at: number,
  outcome?: { kind: string }
): TranscriptItem[] {
  const cancelled = outcome?.kind === 'cancelled';
  const finalizeNode = (item: ToolNode, backgroundAncestor = false): ToolNode => {
    const isLaunchingSubagent =
      cancelled &&
      !backgroundAncestor &&
      item.kind === 'spawn-subagent-tool-call' &&
      item.status === 'running' &&
      !(item.background === true && item.agentId);
    const background =
      backgroundAncestor ||
      (!isLaunchingSubagent && 'background' in item && item.background === true);
    if (isToolGroup(item)) {
      const children = item.children.map((child) => finalizeNode(child, background));
      return { ...item, children, status: toolRunStatus(children) };
    }

    const children = item.children?.map((child) => finalizeNode(child, background));
    if (isLaunchingSubagent) {
      return {
        ...item,
        status: 'error',
        outcome: 'cancelled',
        ...(children?.length ? { children } : {}),
      } as ToolNode;
    }
    const status = item.status === 'running' && !background ? 'done' : item.status;
    return {
      ...item,
      status,
      ...(children?.length ? { children } : {}),
    } as ToolNode;
  };

  return items.map((item): TranscriptItem => {
    switch (item.kind) {
      case 'notification':
      case 'message':
      // A subagent outlives the turn that announced it; its state comes from the parent.
      case 'subagent-session':
        return item;
      case 'thinking':
        return item.status === 'thinking'
          ? { ...item, status: 'done' as const, durationMs: at - item.startedAt }
          : item;
      case 'execute-tool-call':
      case 'read-tool-call':
      case 'create-file-tool-call':
      case 'modify-file-tool-call':
      case 'delete-file-tool-call':
      case 'search-tool-call':
      case 'mcp-tool-call':
      case 'web-fetch-tool-call':
      case 'spawn-subagent-tool-call':
      case 'create-plan-tool-call':
      case 'unknown-tool-call':
      case 'tool-group':
        return finalizeNode(item) as TranscriptItem;
    }
  });
}

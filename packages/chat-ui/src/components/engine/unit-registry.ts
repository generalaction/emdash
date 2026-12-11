/**
 * unit-registry — segmenter and unit-def registries for the flat unit engine.
 *
 * Two independent maps:
 *
 *   SEGMENTERS   — ChatItem.kind → ItemSegmenter
 *                  Defines how each transcript item is split into RenderUnits.
 *
 *   UNIT_REGISTRY — unit.kind → UnitDef
 *                   Defines how each unit kind is measured and rendered.
 *
 * Adding a new ChatItem kind:
 *   1. Implement a UnitDef<D> and an ItemSegmenter in the appropriate folder.
 *   2. Register the segmenter in SEGMENTERS.
 *   3. Register the UnitDef in UNIT_REGISTRY.
 */

import { messageFromItem, messageUnitDef } from '@components/rows/message/message.def';
import { notificationUnitDef } from '@components/rows/notification/notification.def';
import { planFromItem, planUnitDef } from '@components/rows/plan/plan.def';
import { resourceLinkUnitDef } from '@components/rows/resource-link/resource-link.def';
import { subagentSessionUnitDef } from '@components/rows/subagent-session/subagent-session.def';
import { thinkingGroupUnitDef } from '@components/rows/thinking/thinking-group.def';
import { thinkingFromItem, thinkingUnitDef } from '@components/rows/thinking/thinking.def';
import {
  createFileDiffFromItem,
  diffUnitDef,
  modifyFileDiffFromItem,
} from '@components/rows/tools/diff/diff.def';
import { executeFromItem, executeUnitDef } from '@components/rows/tools/execute/execute.def';
import {
  deleteFileOpFromItem,
  fileOpUnitDef,
  readFileOpFromItem,
} from '@components/rows/tools/file-op/file-op.def';
import { subagentFromItem, subagentUnitDef } from '@components/rows/tools/subagent/subagent.def';
import { toolGroupUnitDef } from '@components/rows/tools/tool-group/tool-group.def';
import { toolFromItem, toolUnitDef } from '@components/rows/tools/tool/tool.def';
import { turnOutcomeUnitDef } from '@components/rows/turn-outcome/turn-outcome.def';
import { workingUnitDef } from '@components/rows/working/working.def';
import type { GroupChrome, ItemSegmenter, SegmentCtx, SegmentItem, UnitDef } from '@core/units';
import { unit } from '@core/units';
import { subagentPresentation } from '@emdash/core/runtimes/acp/api/client';
import { isToolNode } from '@state/activity-groups';
import type { ItemNode } from '@state/flatten';
import { deriveToolHeaderState } from '@state/tool-header-state';
import { formatTurnDuration } from '@/lib/format';
import type {
  ActivityGroupItem,
  ChatDiff,
  ChatExecute,
  ChatFileOpToolCall,
  ChatItem,
  ChatMessage,
  ChatPlan,
  ChatSubagentToolCall,
  ChatThinking,
  ChatToolCall,
  SyntheticItem,
  ThinkingGroupItem,
  ToolNode,
} from '@/model';
import { ROW_INSET_X } from './row-metrics';

// ── Native single-unit segmenter for composites ───────────────────────────────
//
// Each composite item becomes exactly one RenderUnit with chrome.insetX so
// the native UnitDef.measure receives the same effective width as Row.tsx used.

type ToolPresentationData =
  | ChatExecute
  | ChatFileOpToolCall
  | ChatDiff
  | ChatPlan
  | ChatSubagentToolCall
  | ChatToolCall;
type RegistryUnitDef = UnitDef<unknown, Record<string, number>>;

function nativePassthrough<T extends SegmentItem>(
  kind: string,
  toData: (item: T, ctx: SegmentCtx) => unknown,
  chrome?: GroupChrome
): ItemSegmenter {
  return {
    kind,
    chrome,
    segment: (item, ctx) => [unit(kind, item, toData(item as T, ctx), { key: 'self' })],
  };
}

/** Chrome shared by all non-user-message composite rows (matches legacy Row.tsx inset). */
const COMPOSITE_CHROME: GroupChrome = { insetX: ROW_INSET_X };

/**
 * User message chrome: full column width (no inset). The card border/padding/bg
 * are handled internally by UserMessageCard, so chrome carries only insetX=0.
 */
const USER_CHROME: GroupChrome = { insetX: 0 };

/**
 * Role-aware message segmenter.
 *
 * Each message becomes exactly one unit with key='self'. The chrome is set
 * per-unit (not on the segmenter) so flatten.ts does not overwrite it with a
 * single shared value — user messages get USER_CHROME (full width), all others
 * get COMPOSITE_CHROME (insetX=ROW_INSET_X).
 */
const messageSegmenter: ItemSegmenter = {
  kind: 'message',
  // No top-level chrome: we set u.chrome per-unit in segment() below so
  // flatten's chrome-copy pass (which only fires when seg.chrome is truthy)
  // cannot overwrite the per-role value we assigned.
  segment: (item, ctx) => {
    const data = messageFromItem(item as ChatMessage, ctx);
    const u = unit('message', item, data, { key: 'self' });
    u.chrome = data.role === 'user' ? USER_CHROME : COMPOSITE_CHROME;
    return [u];
  },
};

function toToolGroupNode(item: ToolNode, ctx: SegmentCtx): ItemNode {
  const header = item.kind === 'tool-group' ? toolFromItem(item, ctx) : toUnitData(item, ctx);
  const children =
    item.kind === 'tool-group'
      ? item.children.map((child: ToolNode) => toToolGroupNode(child, ctx))
      : 'children' in item && item.children
        ? item.children.map((child: ToolNode) => toToolGroupNode(child, ctx))
        : [];
  return {
    item: header,
    children,
    headerState: deriveToolHeaderState(
      item,
      children.map((child) => child.headerState),
      ctx.pendingToolCallIds()
    ),
  };
}

function toUnitData(item: ToolNode, ctx: SegmentCtx): ToolPresentationData {
  switch (item.kind) {
    case 'execute-tool-call':
      return executeFromItem(item, ctx);
    case 'read-tool-call':
      return item.locations?.length ? readFileOpFromItem(item, ctx) : toolFromItem(item, ctx);
    case 'create-file-tool-call':
      return createFileDiffFromItem(item, ctx);
    case 'modify-file-tool-call':
      return modifyFileDiffFromItem(item, ctx);
    case 'delete-file-tool-call':
      return deleteFileOpFromItem(item, ctx);
    case 'create-plan-tool-call':
      return planFromItem(item, ctx);
    case 'spawn-subagent-tool-call':
      return subagentFromItem(item, ctx);
    case 'tool-group':
      return toolFromItem(item, ctx);
    default:
      return toolFromItem(item, ctx);
  }
}

function toolNodeSegment(kind: ToolNode['kind']): ItemSegmenter {
  return {
    kind,
    chrome: COMPOSITE_CHROME,
    segment(item, ctx) {
      const tool = item as ToolNode;
      const children = tool.kind === 'tool-group' ? tool.children : tool.children;
      if (children && children.length > 0) {
        return [unit('tool-group', tool, toToolGroupNode(tool, ctx), { key: 'self' })];
      }
      const data = toUnitData(tool, ctx);
      return [unit(data.kind, tool, data, { key: 'self' })];
    },
  };
}

function activityChild(item: ChatItem | ActivityGroupItem, ctx: SegmentCtx): ItemNode {
  if (item.kind === 'activity-group') return activityNode(item, ctx);
  if (isToolNode(item)) return toToolGroupNode(item, ctx);
  const subagent = item.kind === 'subagent-session' ? subagentPresentation(item) : undefined;
  return {
    item: item.kind === 'thinking' ? thinkingFromItem(item, ctx) : item,
    children: [],
    headerState: {
      active:
        subagent?.working ||
        (item.kind === 'thinking' && item.status === 'thinking') ||
        ('status' in item && item.status === 'running'),
      awaitingPermission: 'awaitingPermission' in item && !!item.awaitingPermission,
      error: subagent?.tone === 'failed' || ('status' in item && item.status === 'error'),
    },
  };
}

function latestRunningChild(children: readonly ItemNode[]): ItemNode | undefined {
  for (let i = children.length - 1; i >= 0; i--) {
    if (children[i].headerState.active) return children[i];
  }
}

function activityLabel(node: ItemNode): string {
  const runningChild = latestRunningChild(node.children);
  if (runningChild) return activityLabel(runningChild);
  const item = node.item;
  switch (item.kind) {
    case 'thinking':
      return item.status === 'thinking' ? 'Thinking' : 'Thought';
    case 'execute': {
      const command = item.inputSummary?.trim() || item.command.trim().split('\n')[0];
      if (!command) return node.headerState.active ? 'Running command' : 'Command';
      return command;
    }
    case 'file-op': {
      const action = { read: 'Read', edit: 'Edit', delete: 'Delete', move: 'Move' }[item.op];
      const path = item.ops.length === 1 ? item.ops[0].path : undefined;
      return path ? `${action} ${path}` : `${action} ${item.ops.length} files`;
    }
    case 'diff':
      return `Edit ${item.path}`;
    case 'tool':
      return [item.name, item.inputSummary].filter(Boolean).join(' · ');
    case 'subagent':
      return item.name;
    case 'subagent-session':
      return item.title ?? 'Subagent';
    default:
      return 'Tool activity';
  }
}

const activityAction: Partial<Record<ChatItem['kind'] | 'activity-group', string>> = {
  'read-tool-call': 'read',
  'search-tool-call': 'search',
  'execute-tool-call': 'command',
  execute: 'command',
  'create-file-tool-call': 'file change',
  'modify-file-tool-call': 'file change',
  'delete-file-tool-call': 'file change',
  diff: 'file change',
  'spawn-subagent-tool-call': 'subagent',
  'subagent-session': 'subagent',
  subagent: 'subagent',
  'activity-group': 'subagent',
};

function activitySummary(items: ActivityGroupItem['items'], children: readonly ItemNode[]): string {
  const calls = items.filter((item) => item.kind !== 'thinking' && item.kind !== 'message');
  if (calls.length === 0)
    return items.some((item) => item.kind === 'message') ? 'Progress updates' : 'Thought';
  if (calls.length === 1) {
    const child = children.find(
      (node) => node.item.kind !== 'thinking' && node.item.kind !== 'message'
    );
    if (child) return activityLabel(child);
  }

  const counts = new Map<string, number>();
  for (const call of calls) {
    const action =
      call.kind === 'file-op'
        ? call.op === 'read'
          ? 'read'
          : 'file change'
        : (activityAction[call.kind] ?? 'tool call');
    const count = call.kind === 'activity-group' ? call.items.length : 1;
    counts.set(action, (counts.get(action) ?? 0) + count);
  }

  return [...counts]
    .map(
      ([action, count]) =>
        `${count} ${action}${count === 1 ? '' : action === 'search' ? 'es' : 's'}`
    )
    .join(' · ');
}

function activityNode(group: ActivityGroupItem, ctx: SegmentCtx): ItemNode {
  // The reducer already wraps consecutive tools for the ordinary transcript.
  // An activity disclosure owns those commands directly in the compact view.
  const items = group.items.flatMap<ChatItem | ActivityGroupItem>((item) =>
    item.kind === 'tool-group' ? item.children : [item]
  );
  const children = items.map((item) => activityChild(item, ctx));
  const latest = latestRunningChild(children);
  const active = latest !== undefined;
  const error = children.some((child) => child.headerState.error);
  const awaitingPermission = children.some((child) => child.headerState.awaitingPermission);
  let name: string;
  if (group.groupType === 'subagents') {
    const running = children.filter((child) => child.headerState.active).length;
    name = `${children.length} subagents${running ? ` · ${running} running` : ''}`;
  } else if (group.groupType === 'turn') {
    name =
      group.durationMs === undefined
        ? 'Worked'
        : `Worked for ${formatTurnDuration(group.durationMs)}`;
  } else if (awaitingPermission && !latest) {
    name = 'Awaiting permission';
  } else if (latest) {
    name = activityLabel(latest);
  } else if (group.active && children.length > 0) {
    name = activityLabel(children[children.length - 1]);
  } else {
    const first = group.items[0];
    name =
      group.items.length === 1 && first.kind === 'tool-group'
        ? first.label
        : activitySummary(items, children);
  }
  return {
    item: {
      kind: 'tool',
      id: group.id,
      name,
      status: active ? 'running' : error ? 'error' : 'done',
    },
    children,
    headerState: {
      active,
      error,
      awaitingPermission,
      errorTitle: error ? 'An action in this group failed' : undefined,
    },
    activityGroup: group.groupType,
  };
}

// ── SEGMENTERS ────────────────────────────────────────────────────────────────

/**
 * Maps ChatItem.kind to its ItemSegmenter.
 *
 * Composites use nativePassthrough with COMPOSITE_CHROME so that their native
 * UnitDef.measure receives the same effective width as the old Row.tsx path
 * (rowWidth - 2 * ROW_INSET_X). The chrome.insetX is applied visually by
 * UnitRow and subtracted from rowWidth before nativeMeasureCtx.
 */
export const SEGMENTERS: Record<string, ItemSegmenter> = {
  message: messageSegmenter,
  'activity-group': nativePassthrough<ActivityGroupItem>(
    'tool-group',
    activityNode,
    COMPOSITE_CHROME
  ),
  notification: nativePassthrough<ChatItem>('notification', (item) => item, COMPOSITE_CHROME),
  thinking: nativePassthrough<ChatThinking>('thinking', thinkingFromItem, COMPOSITE_CHROME),
  'thinking-group': nativePassthrough<ThinkingGroupItem>(
    'thinking-group',
    (item) => item,
    COMPOSITE_CHROME
  ),
  tool: nativePassthrough<ChatItem>('tool', (item) => item, COMPOSITE_CHROME),
  'file-op': nativePassthrough<ChatItem>('file-op', (item) => item, COMPOSITE_CHROME),
  execute: nativePassthrough<ChatItem>('execute', (item) => item, COMPOSITE_CHROME),
  diff: nativePassthrough<ChatItem>('diff', (item) => item, COMPOSITE_CHROME),
  plan: nativePassthrough<ChatItem>('plan', (item) => item, COMPOSITE_CHROME),
  subagent: nativePassthrough<ChatItem>('subagent', (item) => item, COMPOSITE_CHROME),
  'subagent-session': nativePassthrough<ChatItem>(
    'subagent-session',
    (item) => item,
    COMPOSITE_CHROME
  ),
  'resource-link': nativePassthrough<ChatItem>('resource-link', (item) => item, COMPOSITE_CHROME),
  'execute-tool-call': toolNodeSegment('execute-tool-call'),
  'read-tool-call': toolNodeSegment('read-tool-call'),
  'create-file-tool-call': toolNodeSegment('create-file-tool-call'),
  'modify-file-tool-call': toolNodeSegment('modify-file-tool-call'),
  'delete-file-tool-call': toolNodeSegment('delete-file-tool-call'),
  'search-tool-call': toolNodeSegment('search-tool-call'),
  'mcp-tool-call': toolNodeSegment('mcp-tool-call'),
  'web-fetch-tool-call': toolNodeSegment('web-fetch-tool-call'),
  'spawn-subagent-tool-call': toolNodeSegment('spawn-subagent-tool-call'),
  'create-plan-tool-call': toolNodeSegment('create-plan-tool-call'),
  'unknown-tool-call': toolNodeSegment('unknown-tool-call'),
  'tool-group': toolNodeSegment('tool-group'),
  working: nativePassthrough<SyntheticItem>('working', (item) => item, COMPOSITE_CHROME),
  'turn-outcome': nativePassthrough<SyntheticItem>(
    'turn-outcome',
    (item) => item,
    COMPOSITE_CHROME
  ),
};

// ── UNIT_REGISTRY ─────────────────────────────────────────────────────────────

/**
 * Maps unit.kind to its UnitDef.
 *
 * message: single-unit def; measure/Render handle block layout internally.
 * Composite item unit defs also handle their own internal layout.
 */
export const UNIT_REGISTRY: Record<string, RegistryUnitDef> = {
  // Message unit (single unit per message, renders block stack internally)
  message: messageUnitDef as unknown as RegistryUnitDef,
  notification: notificationUnitDef as unknown as RegistryUnitDef,
  // Composite item units (single-unit per ChatItem kind)
  diff: diffUnitDef as unknown as RegistryUnitDef,
  plan: planUnitDef as unknown as RegistryUnitDef,
  thinking: thinkingUnitDef as unknown as RegistryUnitDef,
  'thinking-group': thinkingGroupUnitDef as unknown as RegistryUnitDef,
  'file-op': fileOpUnitDef as unknown as RegistryUnitDef,
  subagent: subagentUnitDef as unknown as RegistryUnitDef,
  'subagent-session': subagentSessionUnitDef as unknown as RegistryUnitDef,
  tool: toolUnitDef as unknown as RegistryUnitDef,
  execute: executeUnitDef as unknown as RegistryUnitDef,
  'resource-link': resourceLinkUnitDef as unknown as RegistryUnitDef,
  // Hierarchical composite: parent tool call with nested children
  'tool-group': toolGroupUnitDef as unknown as RegistryUnitDef,
  working: workingUnitDef as unknown as RegistryUnitDef,
  'turn-outcome': turnOutcomeUnitDef as unknown as RegistryUnitDef,
};

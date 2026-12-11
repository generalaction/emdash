/**
 * ToolGroup — collapsible composite unit for hierarchical tool calls.
 *
 * A tool-group node is rendered as a single collapsible composite row instead
 * of a flat row for each child tool call.
 *
 * Layout:
 *   ┌─ CollapseHeader/SubagentHeader ─────────────────────────────┐
 *   │ ChildStack (expanded only)                                  │
 *   └─────────────────────────────────────────────────────────────┘
 *
 * Collapsed groups are a single header line in every status; a running group
 * only shimmers its label. Nothing opens on its own while children run.
 *
 * Children are dispatched to their native leaf UnitDef.Render with no inset.
 * Multi-level nesting is handled by recursing through `ToolGroupRender`.
 */

import { useTheme } from '@components/contexts/ThemeContext';
import { HEADER_ROW_EXTRA_H, ROW_H } from '@components/engine/row-metrics';
import { CollapseHeader } from '@components/primitives/CollapseHeader';
import { IconPlanList } from '@components/primitives/icons/IconPlanList';
import { IconTerminal } from '@components/primitives/icons/IconTerminal';
import { messageUnitDef } from '@components/rows/message/message.def';
import { subagentSessionUnitDef } from '@components/rows/subagent-session/subagent-session.def';
import { thinkingUnitDef } from '@components/rows/thinking/thinking.def';
import { diffUnitDef } from '@components/rows/tools/diff/diff.def';
import { executeUnitDef } from '@components/rows/tools/execute/execute.def';
import { fileOpUnitDef } from '@components/rows/tools/file-op/file-op.def';
import { SubagentHeader } from '@components/rows/tools/subagent/Subagent';
import {
  subagentHeaderH,
  subagentHeaderHFromLineHeight,
  subagentUnitDef,
} from '@components/rows/tools/subagent/subagent.def';
import { toolUnitDef } from '@components/rows/tools/tool/tool.def';
import type { MeasureCtx, RenderCtx } from '@core/define';
import { withWidth } from '@core/layout/box';
import type { UnitDef } from '@core/units';
import { defineUnit } from '@core/units';
import type { ItemNode } from '@state/flatten';
import { pxTokens } from '@styles/px-tokens';
import { assignInlineVars } from '@vanilla-extract/dynamic';
import type { JSX } from 'solid-js';
import { For, Show, createMemo } from 'solid-js';
import type { ChatItem, ChatSubagentToolCall, ChatToolCall } from '@/model';
import {
  ACTIVITY_SCROLLBAR_WIDTH,
  activityDetails,
  toolGroupCardVars,
  toolGroupRoot,
} from './tool-group.css';
import {
  SUBAGENT_CHILDREN_INSET,
  subagentChildrenOffset,
} from '@components/rows/tools/subagent/subagent.css';

// ── Vars ──────────────────────────────────────────────────────────────────────

export type ToolGroupVars = {
  /** Vertical gap (px) between consecutive children. */
  childGap: number;
};

const TOOL_GROUP_VARS: ToolGroupVars = {
  childGap: 4,
};

const SUBAGENT_GROUP_BOTTOM_SPACER_H = 6;
const ACTIVITY_LIST_MAX_HEIGHT = 320;

// ── Child dispatch table ──────────────────────────────────────────────────────
//
// Direct imports of leaf defs avoids a circular dependency on unit-registry.ts.
// Only tool-family kinds can appear as children.

// oxlint-disable-next-line typescript/no-explicit-any -- registry boundary
const CHILD_DEFS: Record<string, UnitDef<any, any>> = {
  tool: toolUnitDef,
  message: messageUnitDef,
  thinking: thinkingUnitDef,
  'subagent-session': subagentSessionUnitDef,
  subagent: subagentUnitDef,
  execute: executeUnitDef,
  diff: diffUnitDef,
  'file-op': fileOpUnitDef,
};

// ── Geometry helpers ──────────────────────────────────────────────────────────

function headerH(ctx: MeasureCtx): number {
  return ctx.theme.fonts.body.lineHeight + HEADER_ROW_EXTRA_H;
}

function isSubagentItem(item: ChatItem): item is ChatSubagentToolCall {
  return item.kind === 'subagent';
}

function nodeHeaderH(node: ItemNode, ctx: MeasureCtx): number {
  return isSubagentItem(node.item) ? subagentHeaderH(ctx) : headerH(ctx);
}

function subagentGroupBottomSpacerH(item: ChatItem): number {
  return isSubagentItem(item) ? SUBAGENT_GROUP_BOTTOM_SPACER_H : 0;
}

/**
 * Recursively sum the measured heights of all children in `node`.
 * Gaps between consecutive children are included.
 */
function childrenHeight(
  node: ItemNode,
  ctx: MeasureCtx,
  vars: ToolGroupVars,
  estimate: boolean
): number {
  let h = 0;
  for (let i = 0; i < node.children.length; i++) {
    if (i > 0) h += vars.childGap;
    const child = node.children[i];
    if (child.children.length > 0) {
      // Recurse: child is itself a parent.
      h += groupLayout(child, ctx, vars, estimate).totalH;
    } else {
      const def = CHILD_DEFS[child.item.kind];
      const measure = estimate ? def?.estimate : def?.measure;
      h += measure?.(child.item, ctx, def?.vars ?? {}) ?? ROW_H;
    }
  }
  return h;
}

function groupLayout(
  node: ItemNode,
  ctx: MeasureCtx,
  vars: ToolGroupVars,
  estimate = false
): { totalH: number; bodyH: number; childCtx: MeasureCtx } {
  const chromeH = nodeHeaderH(node, ctx) + subagentGroupBottomSpacerH(node.item);
  if (!ctx.expanded(node.item.id)) return { totalH: chromeH, bodyH: 0, childCtx: ctx };

  const contentCtx = isSubagentItem(node.item)
    ? withWidth(ctx, ctx.width - SUBAGENT_CHILDREN_INSET)
    : ctx;
  let childCtx = contentCtx;
  let clippedListH = 0;
  if (node.activityGroup) {
    const collapsed = () => false;
    const listCtx = { ...contentCtx, expanded: collapsed, isCollapsed: collapsed };
    if (childrenHeight(node, listCtx, vars, estimate) > ACTIVITY_LIST_MAX_HEIGHT) {
      childCtx = withWidth(contentCtx, contentCtx.width - ACTIVITY_SCROLLBAR_WIDTH);
      clippedListH =
        childrenHeight(node, withWidth(listCtx, childCtx.width), vars, estimate) -
        ACTIVITY_LIST_MAX_HEIGHT;
    }
  }
  // Only the base list consumes the capped viewport budget. Each disclosure
  // adds its measured height, including width-dependent nested content.
  const bodyH = childrenHeight(node, childCtx, vars, estimate) - Math.max(0, clippedListH);
  return { totalH: chromeH + bodyH, bodyH, childCtx };
}

// ── ChildStack ────────────────────────────────────────────────────────────────

/**
 * Render a leaf child (no children of its own) by dispatching to the native
 * def's Render component. The def is looked up once from CHILD_DEFS; `kind`
 * never changes on an existing item.
 */
function ChildLeaf(props: { node: ItemNode; ctx: RenderCtx; vars: ToolGroupVars }) {
  const def = CHILD_DEFS[props.node.item.kind];
  if (!def) return null;
  // Assign to a PascalCase local so JSX treats it as a component call.
  // oxlint-disable-next-line typescript/no-explicit-any -- registry boundary
  const Renderer = def.Render as (p: { data: ChatItem; ctx: RenderCtx; vars: any }) => JSX.Element;
  return <Renderer data={props.node.item} ctx={props.ctx} vars={def.vars ?? {}} />;
}

/**
 * Render one child node, dispatching to the recursive ToolGroupRender for
 * nested parents or to the native leaf def for leaf children.
 */
function ChildItem(props: { node: ItemNode; ctx: RenderCtx; vars: ToolGroupVars }) {
  return (
    <Show
      when={props.node.children.length > 0}
      fallback={<ChildLeaf node={props.node} ctx={props.ctx} vars={props.vars} />}
    >
      {/* Recursive parent */}
      <ToolGroupRender data={props.node} ctx={props.ctx} vars={props.vars} />
    </Show>
  );
}

function ChildStack(props: { node: ItemNode; ctx: RenderCtx; vars: ToolGroupVars }) {
  return (
    <For each={props.node.children.map(({ item }) => `${item.kind}:${item.id}`)}>
      {(_, i) => {
        // Segmentation rebuilds nodes during streaming. Keep each row and its
        // scroll pane mounted while the item's data changes.
        const child = () => props.node.children[i()];
        return (
          <div
            data-activity-item={child().item.id}
            style={{
              'margin-top': i() > 0 ? `${props.vars.childGap}px` : undefined,
            }}
          >
            <ChildItem node={child()} ctx={props.ctx} vars={props.vars} />
          </div>
        );
      }}
    </For>
  );
}

// ── Render ────────────────────────────────────────────────────────────────────

function ToolGroupRender(props: { data: ItemNode; ctx: RenderCtx; vars: ToolGroupVars }) {
  const theme = useTheme();
  const mCtx = () => props.ctx.measureCtx?.();

  // Inverted semantics: stored "collapsed" = "expanded".
  const isExpanded = () => props.ctx.viewState.isCollapsed(props.data.item.id);

  const isSubagent = () => isSubagentItem(props.data.item);
  const hH = () =>
    isSubagent()
      ? subagentHeaderHFromLineHeight(theme().fonts.body.lineHeight)
      : theme().fonts.body.lineHeight + HEADER_ROW_EXTRA_H;

  const layout = createMemo(() => {
    const ctx = mCtx();
    return ctx ? groupLayout(props.data, ctx, props.vars) : undefined;
  });

  const label = () => {
    const item = props.data.item;
    if (item.kind === 'tool') return (item as ChatToolCall).name;
    return item.kind;
  };

  const activityIcon = () => {
    if (!props.data.activityGroup || props.data.activityGroup === 'turn') return undefined;
    const children = props.data.children;
    let source = children.at(-1);
    for (const child of children) {
      if (child.headerState.active) source = child;
    }
    return source?.item.kind === 'execute' ? <IconTerminal /> : <IconPlanList />;
  };

  // The outer row owns the clip. Nested cards measure only their own content.
  const childContext: RenderCtx = {
    ...props.ctx,
    measureCtx: props.ctx.measureCtx ? () => layout()!.childCtx : undefined,
    clipHeight: undefined,
  };
  const childStack = () => (
    <Show
      when={isSubagent()}
      fallback={<ChildStack node={props.data} ctx={childContext} vars={props.vars} />}
    >
      <div class={subagentChildrenOffset}>
        <ChildStack node={props.data} ctx={childContext} vars={props.vars} />
      </div>
    </Show>
  );

  return (
    <div
      class={toolGroupRoot}
      data-activity-group={props.data.activityGroup}
      style={assignInlineVars(toolGroupCardVars, pxTokens({ height: layout()?.totalH ?? hH() }))}
    >
      <Show
        when={isSubagent()}
        fallback={
          <CollapseHeader
            id={props.data.item.id}
            expanded={isExpanded()}
            active={props.data.headerState.active}
            truncate={!!props.data.activityGroup}
            icon={activityIcon()}
            awaitingPermission={props.data.headerState.awaitingPermission}
            error={props.data.headerState.error}
            errorTitle={props.data.headerState.errorTitle}
            height={hH()}
          >
            {label()}
          </CollapseHeader>
        }
      >
        <SubagentHeader
          item={props.data.item as ChatSubagentToolCall}
          expanded={isExpanded()}
          height={hH()}
          collapsible
        />
      </Show>
      <Show when={isExpanded()}>
        <Show when={props.data.activityGroup} fallback={childStack()}>
          <div
            class={activityDetails}
            data-activity-details
            role="region"
            aria-label={
              props.data.activityGroup === 'subagents'
                ? 'Subagents'
                : props.data.activityGroup === 'turn'
                  ? 'Work details'
                  : 'Tool activity'
            }
            tabIndex={0}
            style={{ height: `${layout()?.bodyH ?? 0}px` }}
          >
            {/* Match the measured text width when overlay scrollbars take up no space. */}
            <div style={{ 'max-width': `${layout()?.childCtx.width ?? 0}px` }}>{childStack()}</div>
          </div>
        </Show>
      </Show>
      <Show when={isSubagent()}>
        <div style={{ height: `${SUBAGENT_GROUP_BOTTOM_SPACER_H}px` }} />
      </Show>
    </div>
  );
}

// ── UnitDef ───────────────────────────────────────────────────────────────────

export const toolGroupUnitDef = defineUnit<ItemNode, ToolGroupVars>({
  kind: 'tool-group',
  margin: { top: 2, bottom: 2 },
  vars: TOOL_GROUP_VARS,

  collapseIds: function collapseIds(node): string[] {
    return [node.item.id, ...node.children.flatMap(collapseIds)];
  },

  estimate(node, ctx, vars): number {
    return groupLayout(node, ctx, vars, true).totalH;
  },

  measure(node, ctx, vars): number {
    return groupLayout(node, ctx, vars).totalH;
  },

  Render: ToolGroupRender,
});

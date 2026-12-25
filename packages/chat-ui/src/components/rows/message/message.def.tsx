import { StreamContext, type StreamAnimation } from '@components/contexts/StreamContext';
import { BlockStackView } from '@components/primitives/BlockStackView';
import { CopyButton } from '@components/primitives/CopyButton';
import { layoutBlockStack } from '@components/rows/markdown/block-stack';
import type { StackLayout } from '@core/compose';
import type { MeasureCtx, Measured, RenderCtx } from '@core/define';
import type { Block } from '@core/markdown/document';
import { blockPlainText } from '@core/markdown/plain-text';
import type { SegmentCtx } from '@core/units';
import { defineUnit } from '@core/units';
import { Show, createMemo } from 'solid-js';
import type { ChatMessage } from '@/model';
import { attachStripHeight, type MessageVars, userInnerWidth } from './metrics';
import { displayedParse, type DisplayMessage } from './stream-presentation';
import { UserMessageCard } from './UserMessageCard';
import { assistantOuter, assistantSrOnly, footerRow, srOnly } from './message.css';

export function messageFromItem(item: ChatMessage, ctx: SegmentCtx): ChatMessage {
  return {
    ...item,
    streaming: ctx.active && item.role === 'assistant',
    attachments: item.attachments?.map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
    })),
  };
}

// ── Measure ───────────────────────────────────────────────────────────────────

export function measureMessage(item: DisplayMessage, ctx: MeasureCtx, vars: MessageVars): number {
  const { userCardPadY, cardBorder, collapsedMaxH, expandedMaxH } = vars;
  const blocks =
    item[displayedParse]?.blocks ??
    (item.streaming
      ? ctx.caches.parseBlocksStreaming(item.id, item.text)
      : ctx.caches.parseBlocks(item.id, item.text));

  if (item.role === 'user') {
    const innerW = userInnerWidth(ctx.width, vars);
    const aH = attachStripHeight(item.attachments?.length ?? 0, innerW, vars);
    if (blocks.length === 0) {
      const fallback = aH + ctx.theme.fonts.body.lineHeight + 2 * userCardPadY + 2 * cardBorder;
      return Math.min(fallback, ctx.expandedId === item.id ? expandedMaxH : collapsedMaxH);
    }
    const innerCtx = { ...ctx, width: innerW };
    const stack = layoutBlockStack(blocks, innerCtx, { isCollapsed: ctx.isCollapsed });
    const contentH = aH + stack.height + 2 * userCardPadY + 2 * cardBorder;
    return Math.min(contentH, ctx.expandedId === item.id ? expandedMaxH : collapsedMaxH);
  }

  if (blocks.length === 0) {
    return ctx.theme.fonts.body.lineHeight + vars.footerH;
  }
  const stack = layoutBlockStack(blocks, ctx, { isCollapsed: ctx.isCollapsed });
  return stack.height + vars.footerH;
}

function AssistantRender(props: { data: DisplayMessage; ctx: RenderCtx; vars: MessageVars }) {
  const mCtx = () => props.ctx.measureCtx?.();

  // One frontier Map per mounted instance — persists across streaming chunks
  // because the <For> in UnitRow keeps this component alive. Shared by ref with
  // StreamContext so Prose.tsx can update it after each render without reactivity.
  //
  // `streaming` and `settledCount` are reactive accessors so Code.tsx effects
  // track the per-block settled transition (fence close or blank-line boundary)
  // and highlight each block exactly once when it crosses that boundary.
  const parsed = createMemo(() => {
    const ctx = mCtx();
    if (!ctx) return { blocks: [] as Block[], settledCount: 0 };
    const displayed = props.data[displayedParse];
    if (displayed) return displayed;
    const blocks = props.data.streaming
      ? ctx.caches.parseBlocksStreaming(props.data.id, props.data.text)
      : ctx.caches.parseBlocks(props.data.id, props.data.text);
    const settledCount = props.data.streaming
      ? ctx.caches.settledBlockCount(props.data.id)
      : blocks.length;
    return { blocks, settledCount };
  });

  const isStreaming = createMemo(() => props.data.streaming === true);
  const settledCount = createMemo(() => parsed().settledCount);

  const streamAnimation: StreamAnimation = {
    frontier: new Map(),
    streaming: isStreaming,
    settledCount,
  };

  const stack = createMemo<Measured<StackLayout> | null>(() => {
    const ctx = mCtx();
    if (!ctx) return null;
    const blocks = parsed().blocks;
    if (blocks.length === 0) return null;
    return layoutBlockStack(blocks, ctx, { isCollapsed: ctx.isCollapsed });
  });

  const totalH = createMemo(() => {
    const ctx = mCtx();
    return (stack()?.height ?? ctx?.theme.fonts.body.lineHeight ?? 0) + props.vars.footerH;
  });

  const plainText = () => {
    if (!mCtx()) return props.data.text;
    return parsed().blocks.map(blockPlainText).join('\n\n');
  };

  return (
    <div class={assistantOuter} style={{ height: `${totalH()}px` }}>
      <div class={`${srOnly} ${assistantSrOnly}`}>{plainText()}</div>
      <StreamContext.Provider value={props.data.streaming ? streamAnimation : null}>
        <Show when={stack()}>{(s) => <BlockStackView node={s()} />}</Show>
      </StreamContext.Provider>
      <div
        class={footerRow}
        style={{ height: `${props.vars.footerH}px` }}
        aria-hidden={props.data.streaming ? 'true' : undefined}
      >
        <Show when={!props.data.streaming}>
          <CopyButton text={props.data.text} variant="inline" label="Copy message" />
        </Show>
      </div>
    </div>
  );
}

// ── MessageUnitRender ─────────────────────────────────────────────────────────

function MessageUnitRender(props: { data: ChatMessage; ctx: RenderCtx; vars: MessageVars }) {
  if (props.data.role === 'user') {
    return <UserMessageCard data={props.data} ctx={props.ctx} vars={props.vars} />;
  }
  return <AssistantRender data={props.data} ctx={props.ctx} vars={props.vars} />;
}

// ── UnitDef ───────────────────────────────────────────────────────────────────

export const messageUnitDef = defineUnit<ChatMessage, MessageVars>({
  kind: 'message',
  margin: { top: 8, bottom: 8 },
  vars: {
    cardBorder: 1,
    collapsedMaxH: 120,
    expandedMaxH: 360,
    userCardPadX: 16,
    userCardPadY: 16,
    attachThumb: 32,
    attachGap: 8,
    footerH: 24,
  },

  estimate(item, ctx, vars): number {
    if (item.role === 'user') {
      const innerW = userInnerWidth(ctx.width, vars);
      const lines = Math.max(1, Math.ceil(item.text.length / 60));
      const aH = attachStripHeight(item.attachments?.length ?? 0, innerW, vars);
      const est =
        aH + lines * ctx.theme.fonts.body.lineHeight + 2 * vars.userCardPadY + 2 * vars.cardBorder;
      return Math.min(est, ctx.expandedId === item.id ? vars.expandedMaxH : vars.collapsedMaxH);
    }
    const lines = Math.max(1, Math.ceil(item.text.length / 60));
    return lines * ctx.theme.fonts.body.lineHeight + vars.footerH;
  },

  measure: measureMessage,

  Render: MessageUnitRender,
});

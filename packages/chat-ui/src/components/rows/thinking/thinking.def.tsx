import { useTheme } from '@components/contexts/ThemeContext';
import { HEADER_ROW_EXTRA_H } from '@components/engine/row-metrics';
import { BlockStackView } from '@components/primitives/BlockStackView';
import { CollapseHeader } from '@components/primitives/CollapseHeader';
import { PreviewWindow } from '@components/primitives/PreviewWindow';
import type { MeasureCtx, RenderCtx } from '@core/define';
import { layoutBlockStack } from '@core/layout/block-stack';
import { flattenBlockHeadings } from '@core/markdown/parse';
import { blockPlainText } from '@core/markdown/plain-text';
import { defineUnit, type SegmentCtx } from '@core/units';
import { pxTokens } from '@styles/px-tokens';
import { assignInlineVars } from '@vanilla-extract/dynamic';
import { Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import type { ChatThinking } from '@/model';
import { thinkingCardVars, thinkingRoot, type ThinkingStyleVars } from './thinking.css';
import { sx } from '@styles/sprinkles.css';

export type ThinkingVars = {
  /** Measure-only: vertical padding baked into the body block-stack layout. */
  padY: number;
  /** Measure-only: preview window height during active thinking. */
  windowH: number;
};

export const THINKING_VARS: ThinkingVars = {
  padY: 8,
  windowH: 72,
};

function thinkingHeaderH(ctx: MeasureCtx): number {
  return ctx.theme.fonts.body.lineHeight + HEADER_ROW_EXTRA_H;
}

type ThinkingData = ChatThinking & { compact?: boolean };

export function thinkingFromItem(item: ChatThinking, ctx: SegmentCtx): ThinkingData {
  return ctx.compactActivity ? { ...item, compact: true } : item;
}

function layoutThinkingBody(item: ThinkingData, ctx: MeasureCtx, vars: ThinkingVars) {
  const blocks = flattenBlockHeadings(ctx.caches.parseBlocks(item.id, item.text));
  const padY = item.compact ? HEADER_ROW_EXTRA_H / 2 : vars.padY;
  const body = layoutBlockStack(blocks, ctx, { padY });
  const first = blocks[0];
  return {
    body,
    inline:
      item.compact &&
      item.status === 'done' &&
      blocks.length === 1 &&
      first.kind === 'prose' &&
      first.variant === 'body' &&
      body.height === ctx.theme.fonts.body.lineHeight + 2 * padY,
    preview: item.compact && first?.kind === 'prose' ? blockPlainText(first) : undefined,
  };
}

function ThinkingHeader(props: {
  item: ThinkingData;
  expanded: boolean;
  headerH: number;
  preview?: string;
}) {
  const startElapsed = Math.floor((Date.now() - props.item.startedAt) / 1000);
  const [elapsed, setElapsed] = createSignal(startElapsed);

  let timer: ReturnType<typeof setInterval> | undefined;

  createEffect(() => {
    if (props.item.status === 'thinking') {
      timer = setInterval(() => {
        setElapsed(Math.floor((Date.now() - props.item.startedAt) / 1000));
      }, 1000);
    } else {
      clearInterval(timer);
      timer = undefined;
    }
  });
  onCleanup(() => clearInterval(timer));

  const label = () => {
    if (props.item.status === 'thinking') {
      if (elapsed() < 1) return 'Thinking';
      return `Thinking ${elapsed()}s`;
    }
    if (!props.expanded && props.preview) return props.preview;
    if (props.item.durationMs !== undefined) {
      if (props.item.durationMs < 1000) return 'Thought briefly';
      return `Thought for ${Math.floor(props.item.durationMs / 1000)}s`;
    }
    return 'Thought';
  };

  return (
    <CollapseHeader
      id={props.item.id}
      expanded={props.expanded}
      active={props.item.status === 'thinking'}
      truncate={!!props.item.compact}
      height={props.headerH}
    >
      <span
        aria-live={props.item.status === 'thinking' ? 'polite' : undefined}
        aria-atomic={props.item.status === 'thinking' ? 'false' : undefined}
      >
        {label()}
      </span>
    </CollapseHeader>
  );
}

export function thinkingMeasure(item: ThinkingData, ctx: MeasureCtx, vars: ThinkingVars): number {
  const headerH = thinkingHeaderH(ctx);
  const isExpanded = ctx.expanded(item.id);
  if (!item.compact && !isExpanded && item.status !== 'thinking') return headerH;

  const { body, inline } = layoutThinkingBody(item, ctx, vars);
  if (inline) return body.height;
  if (isExpanded) return headerH + body.height;
  return item.status === 'thinking' ? headerH + vars.windowH : headerH;
}

export function ThinkingUnitRender(props: {
  data: ThinkingData;
  ctx: RenderCtx;
  vars: ThinkingVars;
}) {
  const theme = useTheme();
  const mCtx = () => props.ctx.measureCtx?.();
  // Inverted semantics: stored "collapsed" bool = "expanded".
  const isExpanded = () => props.ctx.viewState.isCollapsed(props.data.id);

  const headerH = () => theme().fonts.body.lineHeight + HEADER_ROW_EXTRA_H;

  const layout = createMemo(() => {
    const ctx = mCtx();
    return ctx ? layoutThinkingBody(props.data, ctx, props.vars) : undefined;
  });
  const body = () => layout()?.body;

  const totalH = createMemo(() => {
    const ctx = mCtx();
    if (!ctx) return headerH();
    return thinkingMeasure(props.data, ctx, props.vars);
  });

  const showBody = () => isExpanded() || props.data.status === 'thinking';
  const bodyH = () => body()?.height ?? 0;

  const styleVars = (): ThinkingStyleVars => ({ height: totalH() });

  return (
    <div
      class={`${sx({ color: 'fgPassive' })} ${thinkingRoot}`}
      style={assignInlineVars(thinkingCardVars, pxTokens(styleVars()))}
    >
      <Show
        when={!layout()?.inline}
        fallback={<Show when={body()}>{(b) => <BlockStackView node={b()} />}</Show>}
      >
        <ThinkingHeader
          item={props.data}
          expanded={isExpanded()}
          headerH={headerH()}
          preview={layout()?.preview}
        />
        <Show when={showBody()}>
          <Show
            when={isExpanded()}
            fallback={
              <PreviewWindow
                height={props.vars.windowH}
                maxH={props.vars.windowH}
                overlay="fade-top"
                autoScrollBottom={props.data.status === 'thinking'}
                contentHeight={() => bodyH()}
              >
                <Show when={body()}>{(b) => <BlockStackView node={b()} />}</Show>
              </PreviewWindow>
            }
          >
            <Show when={body()}>{(b) => <BlockStackView node={b()} />}</Show>
          </Show>
        </Show>
      </Show>
    </div>
  );
}

export const thinkingUnitDef = defineUnit<ThinkingData, ThinkingVars>({
  kind: 'thinking',
  margin: { top: 6, bottom: 6 },
  vars: THINKING_VARS,

  estimate(item, ctx, vars): number {
    const headerH = thinkingHeaderH(ctx);
    const isExpanded = ctx.expanded(item.id);

    if (!isExpanded) {
      if (item.status === 'thinking') return headerH + vars.windowH;
      return headerH;
    }

    const lines = Math.max(1, Math.ceil((item.text?.length ?? 0) / 60));
    return headerH + 2 * vars.padY + lines * ctx.theme.fonts.body.lineHeight;
  },

  measure: thinkingMeasure,

  Render: ThinkingUnitRender,
});

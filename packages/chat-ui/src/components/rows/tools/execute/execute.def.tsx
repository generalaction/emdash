import { layout, measureNaturalWidth, prepare, prepareWithSegments } from '@chenglou/pretext';
import { ROW_H } from '@components/engine/row-metrics';
import { CollapseHeader } from '@components/primitives/CollapseHeader';
import { CollapsibleCard } from '@components/primitives/CollapsibleCard';
import { IconTerminal } from '@components/primitives/icons';
import type { MeasureCtx, RenderCtx } from '@core/define';
import { defineUnit } from '@core/units';
import { Show, createMemo } from 'solid-js';
import type { ChatExecute } from '@/model';
import { ExecuteBody } from './Execute';
import { executeCommandText, executeHeaderTitle, executeShowsBody } from './execute-layout';
import { executeOutputLines, maxOutputLineWidth, TRUNCATED_LINE_TEXT } from './execute-lines';
import { executeHeaderCommand } from './execute.css';

export { executeFromItem } from './execute.presenter';

export type ExecuteVars = {
  /** Fixed height (px) of the header row. */
  rowH: number;
  /** Border width (px) on each side of the card. */
  border: number;
  /** Horizontal padding on each command line. */
  linePadX: number;
  /** Width and height of the thin native scrollbar. */
  scrollbarSize: number;
  /** Maximum number of visible lines in the output pane. */
  maxOutputLines: number;
};

const EXECUTE_VARS: ExecuteVars = {
  rowH: ROW_H,
  border: 1,
  linePadX: 12,
  scrollbarSize: 8,
  maxOutputLines: 20,
};

/**
 * Vertical chrome. With a body: top card edge + header separator + bottom card
 * edge. Header-only: the header's own separator is clipped by the card shell,
 * so only the two card edges count.
 */
function chromeY(item: ChatExecute, vars: ExecuteVars, showBody: boolean): number {
  return item.compact ? 0 : (showBody ? 3 : 2) * vars.border;
}

function measureExecuteBody(item: ChatExecute, ctx: MeasureCtx, vars: ExecuteVars) {
  const { font, lineHeight } = ctx.theme.fonts.code;
  const border = item.compact ? 0 : 2 * vars.border;
  const width = Math.max(1, ctx.width - border - 2 * vars.linePadX);
  const command = executeCommandText(item.command);
  const prepared = prepare(command, font, { whiteSpace: 'pre-wrap' });
  const commandH = layout(prepared, width, lineHeight).height;

  const outputLines = executeOutputLines(item);
  if (outputLines.length === 0) {
    return { command, outputLines, height: commandH, outputH: 0, scrollX: false, scrollY: false };
  }

  const scrollY = outputLines.length > vars.maxOutputLines;
  const measureLine = (text: string) =>
    measureNaturalWidth(prepareWithSegments(text, font, { whiteSpace: 'pre-wrap' }));
  const outputWidth = item.outputLines
    ? maxOutputLineWidth(item.outputLines, `${font}:${ctx.measureEpoch ?? 0}`, measureLine)
    : 0;
  const truncationWidth = item.outputTruncated ? measureLine(TRUNCATED_LINE_TEXT) : 0;
  const scrollX =
    Math.max(outputWidth, truncationWidth) > width - (scrollY ? vars.scrollbarSize : 0);
  const outputH =
    Math.min(outputLines.length, vars.maxOutputLines) * lineHeight +
    (scrollX ? vars.scrollbarSize : 0);

  return {
    command,
    outputLines,
    height: commandH + lineHeight + outputH,
    outputH,
    scrollX,
    scrollY,
  };
}

function executeUnitH(item: ChatExecute, ctx: MeasureCtx, vars: ExecuteVars): number {
  const showBody = executeShowsBody(item, ctx.expanded(item.id));
  const bodyH = showBody ? measureExecuteBody(item, ctx, vars).height : 0;
  return vars.rowH + chromeY(item, vars, showBody) + bodyH;
}

function ExecuteUnitRender(props: { data: ChatExecute; ctx: RenderCtx; vars: ExecuteVars }) {
  const mCtx = () => props.ctx.measureCtx?.();
  // Inverted semantics: stored "collapsed" bool = "expanded".
  const isExpanded = () => props.ctx.viewState.isCollapsed(props.data.id);

  const showBody = () => executeShowsBody(props.data, isExpanded());
  const title = createMemo(() => executeHeaderTitle(props.data));

  const geometry = createMemo(() => {
    const ctx = mCtx();
    return ctx && showBody() ? measureExecuteBody(props.data, ctx, props.vars) : undefined;
  });
  const totalH = () =>
    props.vars.rowH + chromeY(props.data, props.vars, showBody()) + (geometry()?.height ?? 0);

  const header = () => (
    <span classList={{ [executeHeaderCommand]: title().mono }} title={title().text}>
      {title().text}
    </span>
  );
  const body = () => (
    <Show when={geometry()}>
      {(bodyGeometry) => (
        <ExecuteBody
          compact={props.data.compact}
          command={bodyGeometry().command}
          outputLines={bodyGeometry().outputLines}
          outputH={bodyGeometry().outputH}
          scrollX={bodyGeometry().scrollX}
          scrollY={bodyGeometry().scrollY}
          linePadX={props.vars.linePadX}
          scrollbarSize={props.vars.scrollbarSize}
        />
      )}
    </Show>
  );
  const active = () => props.data.status === 'running' && !props.data.awaitingPermission;
  const failed = () => props.data.status === 'error';

  return (
    <Show
      when={props.data.compact}
      fallback={
        <CollapsibleCard
          id={props.data.id}
          ctx={props.ctx}
          height={totalH()}
          headerH={props.vars.rowH}
          expanded={isExpanded()}
          bodyVisible={showBody()}
          active={active()}
          error={failed()}
          errorTitle={props.data.error}
          awaitingPermission={props.data.awaitingPermission}
          icon={<IconTerminal />}
          header={header()}
        >
          {body()}
        </CollapsibleCard>
      }
    >
      <CollapseHeader
        id={props.data.id}
        height={props.vars.rowH}
        truncate
        expanded={isExpanded()}
        active={active()}
        error={failed()}
        errorTitle={props.data.error}
        awaitingPermission={props.data.awaitingPermission}
        icon={<IconTerminal />}
      >
        {header()}
      </CollapseHeader>
      {body()}
    </Show>
  );
}

export const executeUnitDef = defineUnit<ChatExecute, ExecuteVars>({
  kind: 'execute',
  margin: { top: 2, bottom: 6 },
  vars: EXECUTE_VARS,

  estimate: executeUnitH,
  measure: executeUnitH,

  Render: ExecuteUnitRender,
});

import { useCaches } from '@components/contexts/CachesContext';
import { cancelIdle, scheduleIdle } from '@components/engine/dom-utils';
import { applyTokensToElement, type CodeToken } from '@core/highlight/apply-tokens';
import { For, Show, createEffect, createMemo, onCleanup } from 'solid-js';
import type { ExecuteDisplayLine } from './execute-lines';
import {
  compactExecuteBody,
  executeCommand,
  executeLine,
  executeOutput,
  executeOutputLine,
  executeTruncatedLine,
} from './execute.css';

export type ExecuteBodyProps = {
  compact?: boolean;
  command: string;
  outputLines: ExecuteDisplayLine[];
  outputH: number;
  linePadX: number;
  scrollbarSize: number;
  scrollX: boolean;
  scrollY: boolean;
};

export function ExecuteBody(props: ExecuteBodyProps) {
  const caches = useCaches();
  const command = createMemo(() => props.command);
  let commandEl!: HTMLDivElement;

  createEffect(() => {
    const text = command();

    function paint(lines: CodeToken[][]): void {
      const tokens = lines.flatMap((line, i) => (i === 0 ? line : [{ content: '\n' }, ...line]));
      applyTokensToElement(commandEl, tokens);
    }

    const cached = caches.peekHighlight(text, 'bash');
    if (cached) {
      paint(cached.lines);
      return;
    }

    const handle = scheduleIdle(() => {
      const result = caches.highlight(text, 'bash');
      if (result) paint(result.lines);
    });

    onCleanup(() => cancelIdle(handle));
  });

  return (
    <div classList={{ [compactExecuteBody]: props.compact }}>
      <div
        ref={(el) => {
          commandEl = el;
        }}
        class={`${executeLine} ${executeCommand}`}
        style={{ 'padding-inline': `${props.linePadX}px` }}
      >
        {command()}
      </div>
      <Show when={props.outputLines.length > 0}>
        <div
          class={`${executeLine} ${executeOutput}`}
          role="region"
          aria-label="Command output"
          tabIndex={props.scrollX || props.scrollY ? 0 : undefined}
          style={{
            height: `${props.outputH}px`,
            'overflow-y': props.scrollY ? 'auto' : 'hidden',
            '--execute-scrollbar-size': `${props.scrollbarSize}px`,
          }}
        >
          <For each={props.outputLines}>
            {(line) => (
              <div
                class={executeOutputLine}
                classList={{ [executeTruncatedLine]: line.kind === 'truncated' }}
                style={{ 'padding-inline': `${props.linePadX}px` }}
              >
                {line.text}
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

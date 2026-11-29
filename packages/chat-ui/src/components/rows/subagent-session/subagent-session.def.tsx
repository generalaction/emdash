import { useCommands } from '@components/contexts/CommandsContext';
import { defineUnit } from '@core/units';
import { clsx } from 'clsx';
import { createSignal, onCleanup, Show } from 'solid-js';
import {
  formatElapsed,
  subagentPresentation,
  type TranscriptSubagent,
} from '@emdash/core/runtimes/acp/api/client';
import {
  avatar,
  avatarFallback,
  avatarIcon,
  chevron,
  meta,
  row,
  statusDotDone,
  statusDotFailed,
  statusDotRunning,
  statusDotStopped,
  SUBAGENT_SESSION_ROW_H,
  subtitle,
  text,
  title,
} from './subagent-session.css';
import { textShimmer } from '@styles/effects.css';

const STATUS_DOT = {
  running: statusDotRunning,
  done: statusDotDone,
  failed: statusDotFailed,
  stopped: statusDotStopped,
} as const;

function SubagentSessionRow(props: { data: TranscriptSubagent }) {
  const commands = useCommands();
  const presentation = () => subagentPresentation(props.data);
  const [now, setNow] = createSignal(Date.now());
  const timer = window.setInterval(() => {
    if (presentation().working) setNow(Date.now());
  }, 1000);
  onCleanup(() => window.clearInterval(timer));

  const elapsed = () =>
    formatElapsed(
      (presentation().working ? now() : (props.data.endedAt ?? now())) - props.data.startedAt
    );
  const name = () => props.data.title ?? 'Subagent';
  const icon = () => commands().subagentIcon?.();
  const open = () =>
    commands().onOpenSubagent?.({
      sessionId: props.data.sessionId,
      title: props.data.title,
      itemId: props.data.id,
    });

  return (
    <button
      type="button"
      class={row}
      data-subagent-session={props.data.sessionId}
      aria-label={`Open subagent ${name()}, ${presentation().label}`}
      onClick={open}
    >
      <span class={avatar} aria-hidden="true">
        <Show
          when={icon()}
          fallback={<span class={avatarFallback}>{name().slice(0, 1).toUpperCase()}</span>}
        >
          {(src) => <img class={avatarIcon} src={src()} alt="" draggable={false} />}
        </Show>
        <span class={STATUS_DOT[presentation().tone]} />
      </span>
      <span class={text}>
        <span class={clsx(title, presentation().working && textShimmer)} title={name()}>
          {name()}
        </span>
        <Show when={props.data.description}>
          {(description) => (
            <span class={subtitle} title={description()}>
              {description()}
            </span>
          )}
        </Show>
      </span>
      <span class={meta}>
        <span>{presentation().label}</span>
        {/* A replayed row's times are when it was replayed, not how long it ran. */}
        <Show when={!props.data.replayed}>
          <span>{elapsed()}</span>
        </Show>
        <span class={chevron} aria-hidden="true">
          ›
        </span>
      </span>
    </button>
  );
}

export const subagentSessionUnitDef = defineUnit<TranscriptSubagent, Record<string, never>>({
  kind: 'subagent-session',
  margin: { top: 4, bottom: 4 },
  vars: {},
  estimate: () => SUBAGENT_SESSION_ROW_H,
  measure: () => SUBAGENT_SESSION_ROW_H,
  Render: (props) => <SubagentSessionRow data={props.data} />,
});

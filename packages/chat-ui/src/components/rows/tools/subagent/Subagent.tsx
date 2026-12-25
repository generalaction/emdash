import { IconShieldAlert } from '@components/primitives/icons/IconShieldAlert';
import { clsx } from 'clsx';
import { createSignal, onCleanup, onMount, Show } from 'solid-js';
import type { ChatSubagentToolCall, SubagentPhase } from '@/model';
import {
  subagentChevron,
  subagentChevronExpanded,
  subagentDotCompleted,
  subagentDotFailed,
  subagentDotStopped,
  subagentHeader,
  subagentIndicator,
  subagentName,
  subagentNameRow,
  subagentStatusRow,
  subagentStatusRowCollapsible,
} from './subagent.css';
import { collapseStatusPermission } from '@components/primitives/collapse-header.css';
import { textShimmer } from '@styles/effects.css';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const SPINNER_INTERVAL_MS = 80;

const PHASE_LABELS: Record<SubagentPhase, string> = {
  spawning: 'Spawning',
  running: 'Running',
  completed: 'Completed',
  stopped: 'Stopped',
  failed: 'Failed',
};

function SubagentProgressIndicator(props: { phase: SubagentPhase }) {
  const [frame, setFrame] = createSignal(0);

  onMount(() => {
    if (props.phase !== 'spawning' && props.phase !== 'running') return;
    const interval = window.setInterval(() => {
      setFrame((value) => (value + 1) % SPINNER_FRAMES.length);
    }, SPINNER_INTERVAL_MS);
    onCleanup(() => window.clearInterval(interval));
  });

  const dotClass = () =>
    props.phase === 'completed'
      ? subagentDotCompleted
      : props.phase === 'stopped'
        ? subagentDotStopped
        : subagentDotFailed;

  return (
    <span class={subagentIndicator} aria-label={PHASE_LABELS[props.phase]}>
      <Show
        when={props.phase === 'completed' || props.phase === 'stopped' || props.phase === 'failed'}
        fallback={SPINNER_FRAMES[frame()]}
      >
        <span class={dotClass()} title={PHASE_LABELS[props.phase]} />
      </Show>
    </span>
  );
}

export function SubagentHeader(props: {
  item: ChatSubagentToolCall;
  height: number;
  expanded?: boolean;
  collapsible?: boolean;
}) {
  const label = () => PHASE_LABELS[props.item.phase];
  const name = () => (props.item.background ? `${props.item.name} (background)` : props.item.name);

  return (
    <div class={subagentHeader} style={{ height: `${props.height}px` }}>
      <div class={subagentNameRow}>
        <SubagentProgressIndicator phase={props.item.phase} />
        <span
          class={clsx(
            subagentName,
            props.item.status === 'running' && !props.item.awaitingPermission && textShimmer
          )}
          title={name()}
        >
          {name()}
        </span>
        <Show when={props.item.awaitingPermission}>
          <span
            class={collapseStatusPermission}
            title="Awaiting permission"
            aria-label="awaiting permission"
          >
            <IconShieldAlert />
          </span>
        </Show>
      </div>
      <div
        class={clsx(subagentStatusRow, props.collapsible && subagentStatusRowCollapsible)}
        data-collapse-id={props.collapsible ? props.item.id : undefined}
        role={props.collapsible ? 'button' : undefined}
        aria-expanded={props.collapsible ? Boolean(props.expanded) : undefined}
        title={props.item.phase === 'failed' ? (props.item.error ?? 'Failed') : undefined}
      >
        <span>{label()}</span>
        <Show when={props.collapsible}>
          <span class={clsx(subagentChevron, props.expanded && subagentChevronExpanded)}>›</span>
        </Show>
      </div>
    </div>
  );
}

import { Index, Show, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import {
  MINIMAP_IDLE_WIDTH,
  MINIMAP_MARK_WIDTH,
  railHitArea,
  scrollTranscriptFromRail,
} from './timeline-minimap';
import * as styles from './timeline-minimap.css';

export interface MinimapViewport {
  start: number | null;
  end: number | null;
  current: number | null;
  next: number | null;
}

interface TimelineMinimapProps {
  rows: readonly number[];
  viewport: MinimapViewport;
  sideGutter: number;
  scrollElement: HTMLElement;
  themeStyle: Record<string, string>;
  preview: (row: number) => { prompt: string; reply: string };
  onSelect: (row: number) => void;
}

export function TimelineMinimap(props: TimelineMinimapProps) {
  let root!: HTMLDivElement;
  let rail!: HTMLDivElement;
  const [height, setHeight] = createSignal(64);
  const [hoverIndex, setHoverIndex] = createSignal<number | null>(null);
  const [keyboardIndex, setKeyboardIndex] = createSignal<number | null>(null);
  const [passThrough, setPassThrough] = createSignal(false);
  let pressedOnRail = false;
  let stopWatchingMouse: (() => void) | undefined;

  onMount(() => {
    const scrollElement = props.scrollElement;
    const onWheel = (event: WheelEvent) => scrollTranscriptFromRail(event, scrollElement);
    root.addEventListener('wheel', onWheel, { passive: false });
    const resize = new ResizeObserver(([entry]) => {
      if (entry) setHeight(entry.contentRect.height);
    });
    resize.observe(rail);
    onCleanup(() => {
      root.removeEventListener('wheel', onWheel);
      resize.disconnect();
      stopWatchingMouse?.();
    });
  });

  // Release outside the window can skip mouseup. Check the next mousemove too.
  const watchMouseRelease = (onRelease: () => void) => {
    stopWatchingMouse?.();
    const check = (event: MouseEvent) => {
      if (event.buttons !== 0) return;
      stopWatchingMouse?.();
      stopWatchingMouse = undefined;
      onRelease();
    };
    stopWatchingMouse = () => {
      window.removeEventListener('mousemove', check);
      window.removeEventListener('mouseup', check);
    };
    window.addEventListener('mousemove', check);
    window.addEventListener('mouseup', check);
  };

  const strip = createMemo(() => railHitArea(props.sideGutter));
  const marks = createMemo(() => {
    const prompts = props.rows.length;
    const capacity = Math.max(2, Math.floor(height() / 5));
    const count = Math.min(capacity, prompts);
    return Array.from({ length: count }, (_, index) => {
      const first = Math.ceil((index * prompts) / count);
      const next = Math.ceil(((index + 1) * prompts) / count);
      return { first, next, top: ((index + 0.5) * 100) / count };
    });
  });
  const activeIndex = () => {
    const index = keyboardIndex() ?? hoverIndex();
    return index !== null && index < props.rows.length ? index : null;
  };
  const activeMark = () => {
    const index = activeIndex();
    return index === null ? null : Math.floor((index * marks().length) / props.rows.length);
  };
  const preview = createMemo(() => {
    const index = activeIndex();
    return index === null ? null : props.preview(props.rows[index]);
  });
  const pointIndex = (event: MouseEvent & { currentTarget: HTMLElement }) => {
    const { top, height } = event.currentTarget.getBoundingClientRect();
    if (height === 0) return null;
    const index = Math.floor(((event.clientY - top) / height) * props.rows.length);
    return Math.max(0, Math.min(props.rows.length - 1, index));
  };
  const select = (index: number | null) => {
    if (index !== null && props.rows[index] !== undefined) props.onSelect(props.rows[index]);
  };
  const currentKeyboardIndex = () => keyboardIndex() ?? props.viewport.current ?? 0;
  const move = (delta: number) =>
    setKeyboardIndex(Math.max(0, Math.min(props.rows.length - 1, currentKeyboardIndex() + delta)));

  const previous = () => (props.viewport.current === null ? null : props.viewport.current - 1);
  const next = () => props.viewport.next;
  const navigationInteractive = () => strip().width >= 16 && !passThrough();
  const navigationButton = (direction: 'previous' | 'next', index: () => number | null) => (
    <button
      type="button"
      class={styles.navigation}
      data-direction={direction}
      aria-label={direction === 'previous' ? 'Previous message' : 'Next message'}
      disabled={
        !navigationInteractive() || index() === null || props.rows[index() ?? -1] === undefined
      }
      style={{ 'pointer-events': navigationInteractive() ? 'auto' : 'none' }}
      onClick={() => select(index())}
    >
      <svg
        class={styles.navigationIcon}
        aria-hidden="true"
        width="12"
        height="12"
        viewBox="0 0 12 12"
      >
        <path
          d={direction === 'previous' ? 'M3 7l3-3 3 3' : 'M3 5l3 3 3-3'}
          stroke="currentColor"
          stroke-width="1.25"
          stroke-linecap="round"
          stroke-linejoin="round"
          fill="none"
        />
      </svg>
    </button>
  );

  return (
    <div
      ref={(el) => {
        root = el;
      }}
      class={styles.minimap}
      style={props.themeStyle}
      data-timeline-minimap
      data-persistent={strip().offset > 0}
    >
      <div
        ref={(el) => {
          rail = el;
        }}
        class={styles.rail}
        style={{
          height: `min(${props.rows.length * 8}px, max(64px, calc(100% - 236px)))`,
          left: `${strip().offset}px`,
          width: `${strip().width}px`,
          'pointer-events': strip().width > 0 && !passThrough() ? 'auto' : 'none',
        }}
        onMouseDown={() => {
          if (pressedOnRail) return;
          pressedOnRail = true;
          watchMouseRelease(() => (pressedOnRail = false));
        }}
        onMouseMove={(event) => {
          if (event.buttons === 0 || pressedOnRail || passThrough()) return;
          setPassThrough(true);
          watchMouseRelease(() => setPassThrough(false));
        }}
      >
        {navigationButton('previous', previous)}
        <button
          type="button"
          class={styles.hitTarget}
          aria-label={
            preview()?.prompt ? `Jump to message: ${preview()?.prompt}` : 'Jump to message'
          }
          onFocus={() => setKeyboardIndex(props.viewport.current ?? 0)}
          onBlur={() => setKeyboardIndex(null)}
          onMouseDown={(event) => event.preventDefault()}
          onMouseMove={(event) => {
            if (event.buttons === 0 || pressedOnRail) setHoverIndex(pointIndex(event));
          }}
          onMouseLeave={() => setHoverIndex(null)}
          onClick={(event) => {
            select(event.detail === 0 ? currentKeyboardIndex() : pointIndex(event));
            if (event.detail > 0) event.currentTarget.blur();
          }}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            switch (event.key) {
              case 'ArrowDown':
                move(1);
                break;
              case 'ArrowUp':
                move(-1);
                break;
              case 'Home':
                setKeyboardIndex(0);
                break;
              case 'End':
                setKeyboardIndex(props.rows.length - 1);
                break;
              case 'Escape':
                if (activeIndex() === null) return;
                setKeyboardIndex(null);
                setHoverIndex(null);
                break;
              default:
                return;
            }
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <Index each={marks()}>
            {(group, index) => {
              const width = () => {
                const marked = activeMark();
                const distance = marked === null ? Infinity : Math.abs(index - marked);
                const pixels = [MINIMAP_MARK_WIDTH, 16, 10][distance] ?? MINIMAP_IDLE_WIDTH;
                return pixels / MINIMAP_MARK_WIDTH;
              };
              return (
                <span
                  aria-hidden="true"
                  class={styles.mark}
                  data-minimap-mark
                  data-current={activeMark() === index}
                  data-in-view={
                    props.viewport.start !== null &&
                    props.viewport.end !== null &&
                    props.rows[group().first] <= props.viewport.end &&
                    (props.rows[group().next] ?? Infinity) > props.viewport.start
                  }
                  style={{
                    top: `${group().top}%`,
                    transform: `translateY(-50%) scaleX(${width()})`,
                  }}
                />
              );
            }}
          </Index>
          <Show when={preview()}>
            {(message) => (
              <span
                aria-hidden="true"
                class={styles.preview}
                style={{
                  top: `${marks()[activeMark() ?? 0]?.top ?? 0}%`,
                }}
              >
                <span class={styles.previewPrompt}>{message().prompt || 'User message'}</span>
                <Show when={message().reply}>
                  <span class={styles.previewReply}>{message().reply}</span>
                </Show>
              </span>
            )}
          </Show>
        </button>
        {navigationButton('next', next)}
      </div>
    </div>
  );
}

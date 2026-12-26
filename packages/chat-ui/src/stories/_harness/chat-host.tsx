/**
 * Shared story host utilities.
 *
 * ChatHost wraps ChatRoot in a Solid component so stories can use Solid's
 * reactive system to feed data; `expandId` starts one item already opened.
 * ScriptedChat runs a scripted sequence of TranscriptApi calls and re-runs on
 * every story re-mount.
 *
 * All hosts default onStop to commit the active turn as cancelled so stop-button
 * stories work interactively out of the box.
 */

import { DEFAULT_THEME } from '@core/theme';
import type { TranscriptApi } from '@state/transcript';
import { createEffect, getOwner, onCleanup, onMount, runWithOwner, type JSX } from 'solid-js';
import { createChatContext } from '@/chat-context';
import { ChatRoot } from '@/ChatRoot';
import type {
  ChatCommands,
  ChatItem,
  CommandProvider,
  MentionProvider,
  TranscriptTurn,
} from '@/index';
import { createChatState } from '@/state/chat-state';
import { storyViewport } from './chat-host.css';

/**
 * Viewport box for stories. Only sizes the scroll viewport — the centered
 * content column (max-width) is owned by ChatRoot. The viewport is wider than
 * the content cap so the centering and full-width scrollbar are visible.
 */
function StoryViewport(props: { height?: number; width?: number; children: JSX.Element }) {
  return (
    <div
      class={storyViewport}
      style={{
        width: props.width ? `${props.width}px` : '880px',
        height: `${props.height ?? 600}px`,
      }}
    >
      {props.children}
    </div>
  );
}

/** Props shared by story hosts. */
export type ChatHostProps = {
  items?: Array<ChatItem | TranscriptTurn>;
  /** Override viewport width in px (default: 880). */
  width?: number;
  /** Viewport height in px (default: 600). */
  height?: number;
  /** Id of an item to expand before the first render. */
  expandId?: string;
  /** Optional mention provider — when supplied, @-token text renders as pills. */
  mentionProvider?: MentionProvider;
  /** Optional command provider — when supplied, /token text renders as chips. */
  commandProvider?: CommandProvider;
};

/**
 * Build a ChatCommands object with an optimistic stop (commit the active turn as
 * cancelled on stop) so stop-button stories work interactively out of the box.
 */
function makeCommands(transcript: TranscriptApi): () => ChatCommands {
  return () => ({
    onStop: () => {
      transcript.activeTurn.commit('cancelled');
    },
    onViewMermaid: (arg) => {
      // eslint-disable-next-line no-console
      console.log('[story] onViewMermaid', arg);
    },
  });
}

/**
 * Full ChatRoot host — renders a ChatRoot inline Solid component
 * so stories can inspect the Solid reactive tree in devtools.
 */
export function ChatHost(props: ChatHostProps) {
  const ctx = createChatContext({
    theme: DEFAULT_THEME,
    mentionProvider: props.mentionProvider,
    commandProvider: props.commandProvider,
  });
  const state = createChatState(ctx);
  onCleanup(() => {
    state.dispose();
    ctx.dispose();
  });

  createEffect(() => {
    state.transcript.history.seed(toTurns(props.items ?? []));
  });

  if (props.expandId !== undefined) state.viewState.toggleCollapsed(props.expandId);

  return (
    <StoryViewport height={props.height} width={props.width}>
      <ChatRoot
        context={ctx}
        state={state}
        stickToBottom
        pinUserMessages
        commands={makeCommands(state.transcript)}
      />
    </StoryViewport>
  );
}

export type ScriptStep =
  | { kind: 'seed'; items: Array<ChatItem | TranscriptTurn> }
  | { kind: 'call'; fn: (api: TranscriptApi) => void }
  | { kind: 'wait'; ms: number };

export function ScriptedChat(props: { script: ScriptStep[]; height?: number; width?: number }) {
  const ctx = createChatContext({ theme: DEFAULT_THEME });
  const state = createChatState(ctx);
  onCleanup(() => {
    state.dispose();
    ctx.dispose();
  });

  const api = state.transcript;

  onMount(() => {
    const owner = getOwner();
    let idx = 0;
    let pendingTimer: ReturnType<typeof setTimeout> | undefined;

    function runNext() {
      if (idx >= props.script.length) return;
      const step = props.script[idx++];
      if (step.kind === 'seed') {
        api.history.seed(toTurns(step.items));
        runNext();
      } else if (step.kind === 'call') {
        runWithOwner(owner, () => step.fn(api));
        runNext();
      } else {
        pendingTimer = setTimeout(() => {
          pendingTimer = undefined;
          runWithOwner(owner, runNext);
        }, step.ms);
      }
    }

    onCleanup(() => {
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        pendingTimer = undefined;
      }
    });

    runNext();
  });

  return (
    <StoryViewport height={props.height} width={props.width}>
      <ChatRoot
        context={ctx}
        state={state}
        stickToBottom
        pinUserMessages
        commands={makeCommands(state.transcript)}
      />
    </StoryViewport>
  );
}

function toTurns(items: Array<ChatItem | TranscriptTurn>): TranscriptTurn[] {
  if (items.length === 0) return [];
  if (items.every((item) => 'items' in item)) return items as TranscriptTurn[];
  return [
    {
      id: 'story-turn',
      seq: 0,
      initiator: 'user',
      items: items.map((item, index) => ({
        ...item,
        seq: (item as { seq?: number }).seq ?? index,
      })) as TranscriptTurn['items'],
    },
  ];
}

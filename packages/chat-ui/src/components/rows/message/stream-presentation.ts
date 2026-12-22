import type { FrameScheduler } from '@components/engine/frame-scheduler';
import { captureStreamSnapshot, type ChatCaches } from '@core/caches';
import type { Block } from '@core/markdown/document';
import type { RenderUnit } from '@core/units';
import { createComputed, createSignal, onCleanup, type Accessor, type Setter } from 'solid-js';
import type { ChatMessage } from '@/model';

export const displayedParse = Symbol('displayed message blocks');
export type DisplayMessage = ChatMessage & {
  [displayedParse]?: { blocks: Block[]; settledCount: number };
};
// An index is not a row identity: prepend, model swaps and Working → message
// can all reuse it. Give each logical row its own accessor, carrying a COMPLETE
// unit; neither its definition nor its subscribers can ever see another kind's data.
export function createPresentedRow(
  unit: () => RenderUnit | undefined,
  caches: () => ChatCaches,
  scheduler: FrameScheduler
) {
  const [row, mount] = createSignal<Accessor<RenderUnit>>();
  let update: Setter<RenderUnit> | undefined;
  let owner: ChatCaches | undefined;
  let id: string | undefined;
  let kind: string | undefined;
  let tail:
    | {
        text: string;
        snapshot: ReturnType<typeof captureStreamSnapshot>;
        parsed?: DisplayMessage[typeof displayedParse];
      }
    | undefined;
  function publish(value: RenderUnit) {
    if (update) update(value);
    else {
      const [read, write] = createSignal(value);
      update = write;
      mount(() => read);
    }
  }
  createComputed(() => {
    const next = unit();
    const cache = caches();
    if (owner !== cache || id !== next?.id || kind !== next?.kind) {
      owner = cache;
      id = next?.id;
      kind = next?.kind;
      update = undefined;
      tail = undefined;
      mount(undefined);
    }
    if (!next) return;
    const item = next.data as ChatMessage;
    if (next.kind !== 'message' || item.role !== 'assistant' || !item.streaming) {
      tail = undefined;
      publish(next);
      return;
    }
    // Ingest every changed prefix in delivery order, even while frames are
    // paused. Sibling updates may change row metadata, but not these blocks.
    if (tail?.text !== item.text)
      tail = { text: item.text, snapshot: captureStreamSnapshot(cache, item.id, item.text) };
    const current = tail;
    const display = () => {
      current.parsed ??= {
        blocks: current.snapshot.read(),
        settledCount: current.snapshot.settled,
      };
      publish({
        ...next,
        data: { ...item, [displayedParse]: current.parsed } satisfies DisplayMessage,
      });
    };
    if (current.parsed) display();
    else onCleanup(scheduler.present(display, !update)); // superseded, frozen, replaced or unmounted
  });
  return row;
}

import {
  appendReturnedPrompts,
  type PromptAttachment,
  type QueuedPrompt,
} from '@emdash/core/runtimes/acp/api/client';
import { reaction, type IReactionDisposer } from 'mobx';

export type HandbackComposer = {
  text(): string;
  /** Sets the draft text and adds these attachments to the draft's. */
  set(text: string, attachments: PromptAttachment[]): void;
  /** Saves the draft (the draft memento's flush). */
  save(): Promise<void>;
};

export type HandbackDeps = {
  remove(id: string): Promise<{ success: boolean; error?: unknown }>;
  notify(count: number): void;
  failed(error: unknown): void;
};

/**
 * Queued prompts the agent exited without getting come back into the composer, after what is
 * there. Once the draft is saved they are removed from the runtime, which holds them only in
 * memory.
 */
export async function handBackReturnedPrompts(
  returned: readonly QueuedPrompt[],
  composer: HandbackComposer,
  deps: HandbackDeps
): Promise<void> {
  if (returned.length === 0) return;
  const { text, added } = appendReturnedPrompts(composer.text(), returned);
  if (added.length > 0) {
    composer.set(
      text,
      added.flatMap((prompt) => prompt.attachments ?? [])
    );
    deps.notify(added.length);
  }
  try {
    await composer.save();
    for (const prompt of returned) {
      const result = await deps.remove(prompt.id);
      if (!result.success) return deps.failed(result.error);
    }
  } catch (error) {
    deps.failed(error);
  }
}

/** Hands back the returned prompts `read` observes, now and whenever they change. */
export function watchReturnedPrompts(
  read: () => readonly QueuedPrompt[] | undefined,
  composer: HandbackComposer,
  deps: HandbackDeps
): IReactionDisposer {
  return reaction(
    read,
    (returned) => void handBackReturnedPrompts(returned ?? [], composer, deps),
    {
      fireImmediately: true,
    }
  );
}

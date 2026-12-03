/**
 * @vitest-environment jsdom
 */
/**
 * Law: for any composer state (working or idle, submit allowed or not, disabled or not, with or
 * without an `onSubmitWhileWorking` handler) and any draft, pressing Enter calls at most one
 * handler, at most once: `onSubmitWhileWorking(text)` when working with a handler and non-blank
 * text, never `onSubmit` while working, `onSubmit(text)` when idle, submittable and non-blank,
 * and nothing when disabled or blank.
 *
 * Guards 52a16ff08c (#2791): pressing Enter while the agent was working was dropped because the
 * composer unwired the editor's submit when `canSubmit` was false, so mid-turn prompts were never
 * queued. Only this composer half of the fix is covered; the app half (edc4b89e4a, the chat
 * store queueing the prompt) is not.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import fc from 'fast-check';
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { PromptEditorRef } from '../prompt-editor/types';
import { ChatComposer } from './index';

const draftArb = fc.oneof(fc.constantFrom('', ' ', '  '), fc.stringMatching(/^[a-z][a-z ]{0,11}$/));

describe('ChatComposer Enter submit routing (property)', () => {
  const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

  it('routes Enter to exactly the handler the composer state calls for', { timeout }, () => {
    fc.assert(
      fc.property(
        fc.record({
          isWorking: fc.boolean(),
          canSubmit: fc.boolean(),
          disabled: fc.boolean(),
          hasWhileWorking: fc.boolean(),
          draft: draftArb,
        }),
        ({ isWorking, canSubmit, disabled, hasWhileWorking, draft }) => {
          const editorRef = createRef<PromptEditorRef>();
          const onSubmit = vi.fn();
          const onSubmitWhileWorking = vi.fn();
          const { getByTestId, unmount } = render(
            <ChatComposer
              editorApiRef={editorRef}
              isWorking={isWorking}
              canSubmit={canSubmit}
              disabled={disabled}
              onSubmit={onSubmit}
              onSubmitWhileWorking={hasWhileWorking ? onSubmitWhileWorking : undefined}
            />
          );
          try {
            expect(editorRef.current, 'editor API is set on mount').not.toBeNull();
            act(() => editorRef.current?.setText(draft));
            const text = editorRef.current?.getText() ?? '';
            fireEvent.keyDown(getByTestId('prompt-editor'), { key: 'Enter' });

            const blank = text.trim() === '';
            const expectWhileWorking = !disabled && !blank && isWorking && hasWhileWorking;
            const expectSubmit = !disabled && !blank && !isWorking && canSubmit;
            expect(onSubmitWhileWorking).toHaveBeenCalledTimes(expectWhileWorking ? 1 : 0);
            if (expectWhileWorking) expect(onSubmitWhileWorking).toHaveBeenCalledWith(text);
            expect(onSubmit).toHaveBeenCalledTimes(expectSubmit ? 1 : 0);
            if (expectSubmit) expect(onSubmit).toHaveBeenCalledWith(text);
          } finally {
            unmount();
            cleanup();
          }
        }
      ),
      { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
    );
  });
});

/**
 * Edit menu Undo and Redo act on whatever has focus, one step at a time, in a real browser:
 * - a plain input or text area: the browser's own undo;
 * - the prompt editor: its own history, one step per action (typing, then a paste);
 * - the focused code editor: Monaco's undo or redo for that editor only;
 * - a terminal pane: nothing.
 * The desktop host's `menu-undo` and `menu-redo` events map to these commands.
 *
 * Guards: #3663, the Edit menu's Undo and Redo emitted events that nothing handled.
 */
import { PromptEditorModel, ChatComposer } from '@emdash/ui/react/components';
import { act, cleanup, render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { editCommandForHostEvent, runEditCommand } from '@renderer/lib/edit-commands';

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Types into the focused field as the browser's editing would, one undoable edit. */
function typeNative(text: string) {
  document.execCommand('insertText', false, text);
}

describe('Edit menu Undo and Redo', () => {
  for (const tag of ['input', 'textarea'] as const) {
    it(`undoes and redoes natively in a focused ${tag}, one edit at a time`, () => {
      const field = document.body.appendChild(document.createElement(tag));
      field.focus();
      typeNative('first');
      typeNative(' second');
      expect(field.value).toBe('first second');
      expect(runEditCommand('undo')).toBe(true);
      expect(field.value).toBe('first');
      expect(runEditCommand('undo')).toBe(true);
      expect(field.value).toBe('');
      expect(runEditCommand('redo')).toBe(true);
      expect(field.value).toBe('first');
      expect(runEditCommand('redo')).toBe(true);
      expect(field.value).toBe('first second');
    });
  }

  it('steps the prompt editor back one action at a time: the paste, then the typing', async () => {
    const model = new PromptEditorModel();
    const result = render(createElement(ChatComposer, { model, onSubmit: () => {} }));
    const editorElement = result.container.querySelector<HTMLElement>(
      '[data-testid="prompt-editor"]'
    )!;
    editorElement.focus();
    act(() => typeNative('replace WORD'));
    await wait(600);
    const editor = (
      editorElement as HTMLElement & {
        editor: {
          commands: { setTextSelection(r: { from: number; to: number }): boolean };
          view: { pasteText(t: string): boolean };
        };
      }
    ).editor;
    act(() => {
      editor.commands.setTextSelection({ from: 9, to: 13 });
      editor.view.pasteText('https://example.com/42');
    });
    expect(model.getText()).toBe('replace https://example.com/42');
    act(() => void runEditCommand('undo'));
    expect(model.getText()).toBe('replace WORD');
    act(() => void runEditCommand('undo'));
    expect(model.getText()).toBe('');
    act(() => void runEditCommand('redo'));
    expect(model.getText()).toBe('replace WORD');
    act(() => void runEditCommand('redo'));
    expect(model.getText()).toBe('replace https://example.com/42');
    result.unmount();
    model.dispose();
  });

  it('runs undo and redo in the focused code editor only', () => {
    const focused = { hasTextFocus: () => true, trigger: vi.fn() };
    const other = { hasTextFocus: () => false, trigger: vi.fn() };
    const monaco = { editor: { getEditors: () => [other, focused] } };
    const host = document.body.appendChild(document.createElement('textarea'));
    host.focus();
    expect(runEditCommand('undo', document, monaco)).toBe(true);
    expect(runEditCommand('redo', document, monaco)).toBe(true);
    expect(focused.trigger.mock.calls).toEqual([
      ['menu', 'undo', null],
      ['menu', 'redo', null],
    ]);
    expect(other.trigger).not.toHaveBeenCalled();
  });

  it('does nothing in a terminal pane', () => {
    const terminal = document.body.appendChild(document.createElement('div'));
    terminal.className = 'xterm';
    const helper = terminal.appendChild(document.createElement('textarea'));
    helper.focus();
    typeNative('ls');
    expect(runEditCommand('undo')).toBe(false);
    expect(helper.value).toBe('ls');
  });

  it('maps the desktop host menu events to the commands', () => {
    expect(editCommandForHostEvent({ type: 'menu-undo' })).toBe('undo');
    expect(editCommandForHostEvent({ type: 'menu-redo' })).toBe('redo');
    expect(editCommandForHostEvent({ type: 'menu-check-for-updates' })).toBeNull();
  });
});

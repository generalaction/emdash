/** @vitest-environment jsdom */
/**
 * Property tests: the prompt editor sends exactly the text the user typed or pasted.
 *
 * Law, for every sequence of typed text, pasted text, line breaks (Shift+Enter), mentions and
 * slash commands, built from Markdown delimiters (`, ``, ```, *, **, _, __, ~, ~~) mixed with words,
 * spaces and line breaks, balanced or not, around and inside words, against the real editor model
 * attached to a real view (input rules and paste rules run as they do in the app):
 * - the serialized text equals what was entered, with mentions and commands in their text form;
 * - undoing everything gives the empty prompt, and redoing everything gives that text again;
 * - typing into the middle of it inserts exactly there;
 * - a draft restored from its saved text serializes to that text.
 * The only change the editor makes is the documented one: trailing line breaks are dropped.
 * Pasted text has no blank lines here: plain-text paste merges consecutive line breaks
 * (a separate question, not part of this law).
 *
 * Guards: #3661, inline code, bold, italic and strike marks dropped their delimiters.
 */
import { act, cleanup, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PromptEditor } from './prompt-editor';
import { PromptEditorModel } from './prompt-editor-model';
import { serializeNode } from './serialize';
import type { MentionItem } from './types';

// One editor per run: the time limit follows the configured run count (agents/workflows/testing.md).
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = { interruptAfterTimeLimit: timeout * 0.8, markInterruptAsFailure: true };

// jsdom has no ClipboardEvent; ProseMirror's pasteText builds one.
globalThis.ClipboardEvent ??= class extends Event {
  readonly clipboardData: DataTransfer | null;
  constructor(type: string, init?: ClipboardEventInit) {
    super(type, init);
    this.clipboardData = init?.clipboardData ?? null;
  }
} as typeof ClipboardEvent;

// jsdom has no layout; scrolling the selection into view asks for rectangles.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

afterEach(cleanup);

const TOKENS = [
  '`',
  '``',
  '```',
  '*',
  '**',
  '_',
  '__',
  '~',
  '~~',
  ' ',
  '  ',
  'x',
  'init',
  'npm test',
  'a_b',
  '-',
  '#',
  '>',
  '1.',
  '[',
  '](',
  ')',
  '\\',
  '@',
  '/',
  'é',
  '\t',
];
const textOf = (newlines: boolean) =>
  fc
    .array(fc.constantFrom(...TOKENS, ...(newlines ? ['\n'] : [])), { minLength: 1, maxLength: 12 })
    .map((parts) => parts.join(''));

const MENTIONS: Array<{ item: MentionItem; text: string }> = [
  {
    item: { id: 'src/__init__.py', label: 'src/__init__.py', kind: 'file', name: '__init__.py' },
    text: '@[__init__.py](src/__init__.py)',
  },
  {
    item: { id: 'docs/a b.md', label: 'docs/a b.md', kind: 'file', name: 'a b.md' },
    text: '@[a b.md](<docs/a b.md>)',
  },
];

type Step =
  | { kind: 'type'; text: string }
  | { kind: 'paste'; text: string }
  | { kind: 'mention'; index: number }
  | { kind: 'command'; name: string };
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: textOf(true).map((text) => ({ kind: 'type' as const, text })) },
  {
    weight: 3,
    arbitrary: textOf(true)
      .filter((text) => !text.includes('\n\n'))
      .map((text) => ({ kind: 'paste' as const, text })),
  },
  {
    weight: 1,
    arbitrary: fc.nat(MENTIONS.length - 1).map((index) => ({ kind: 'mention' as const, index })),
  },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom('review', 'fix_it')
      .map((name) => ({ kind: 'command' as const, name })),
  }
);

function mount(model: PromptEditorModel, onSubmit?: (text: string) => void) {
  const result = render(<PromptEditor model={model} onSubmit={onSubmit} />);
  const element = result.container.querySelector('[data-testid="prompt-editor"]');
  const editor = (element as HTMLElement & { editor: Editor }).editor;
  return { editor, unmount: result.unmount };
}

/** Types `text` key by key through the view's text input handlers; `\n` is Shift+Enter. */
function typeText(editor: Editor, text: string) {
  for (const ch of text) {
    if (ch === '\n') {
      editor.commands.setHardBreak();
      continue;
    }
    const view = editor.view;
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(ch, from, to);
    if (!view.someProp('handleTextInput', (f) => f(view, from, to, ch, insert))) {
      view.dispatch(insert());
    }
  }
}

/** Runs the steps at the cursor; returns the text they enter. */
function enter(editor: Editor, model: PromptEditorModel, steps: Step[]): string {
  let expected = '';
  act(() => {
    for (const s of steps) {
      if (s.kind === 'type') typeText(editor, s.text);
      if (s.kind === 'paste') editor.view.pasteText(s.text);
      if (s.kind === 'mention') model.insertMention(MENTIONS[s.index]!.item);
      if (s.kind === 'command') {
        editor.commands.insertContent([
          { type: 'slashCommand', attrs: { id: s.name, name: s.name } },
          { type: 'text', text: ' ' },
        ]);
      }
      expected +=
        s.kind === 'mention'
          ? `${MENTIONS[s.index]!.text} `
          : s.kind === 'command'
            ? `/${s.name} `
            : s.text;
    }
  });
  return expected;
}

const sent = (text: string) => text.replace(/\n+$/, '');

/**
 * Every cursor position in text, with the length of the serialized text before it (paragraphs
 * joined by line breaks, without the trim of trailing ones that sending applies).
 */
function cursorPositions(editor: Editor): Array<{ pos: number; offset: number }> {
  const doc = editor.state.doc;
  const positions: Array<{ pos: number; offset: number }> = [];
  for (let pos = 0; pos <= doc.content.size; pos++) {
    if (doc.resolve(pos).parent.inlineContent) {
      const blocks: string[] = [];
      doc.cut(0, pos).forEach((block) => blocks.push(serializeNode(block)));
      positions.push({ pos, offset: blocks.join('\n').length });
    }
  }
  return positions;
}

describe('the prompt editor keeps typed text', () => {
  it(
    'sends what was typed or pasted, through undo, redo and edits in the middle',
    () => {
      fc.assert(
        fc.property(
          fc.array(step, { minLength: 1, maxLength: 6 }),
          textOf(false),
          fc.double({ min: 0, max: 1, noNaN: true }),
          (steps, insertion, at) => {
            const model = new PromptEditorModel();
            const { editor, unmount } = mount(model);
            try {
              act(() => editor.commands.focus('end'));
              const entered = enter(editor, model, steps);
              const expected = sent(entered);
              expect(model.getText()).toBe(expected);

              act(() => {
                while (editor.commands.undo());
              });
              expect(model.getText()).toBe('');
              act(() => {
                while (editor.commands.redo());
              });
              expect(model.getText()).toBe(expected);

              const positions = cursorPositions(editor);
              const { pos, offset } = positions[Math.floor(at * (positions.length - 1))]!;
              act(() => editor.commands.setTextSelection(pos));
              act(() => typeText(editor, insertion));
              expect(model.getText()).toBe(
                sent(entered.slice(0, offset) + insertion + entered.slice(offset))
              );
            } finally {
              unmount();
              model.dispose();
            }
          }
        ),
        interrupt
      );
    },
    timeout
  );

  it(
    'restores a saved draft text unchanged',
    () => {
      fc.assert(
        fc.property(fc.array(textOf(true), { maxLength: 4 }), (parts) => {
          const text = parts.join('');
          const model = new PromptEditorModel();
          const { unmount } = mount(model);
          try {
            act(() => model.setText(text));
            expect(model.getText()).toBe(sent(text));
            const restored = new PromptEditorModel({ text });
            expect(restored.getText()).toBe(text);
            restored.dispose();
          } finally {
            unmount();
            model.dispose();
          }
        }),
        interrupt
      );
    },
    timeout
  );

  const ISSUE = [
    'run `npm test` now',
    'fix **this** first',
    'rename __init__ here',
    '*x*',
    '_x_',
    '~~x~~',
    'run `npm test` and look at __init__',
  ];
  for (const how of ['type', 'paste'] as const) {
    it.each(ISSUE)(`submits %s exactly when ${how}d`, (text) => {
      const model = new PromptEditorModel();
      const onSubmit = vi.fn();
      const { editor, unmount } = mount(model, onSubmit);
      act(() => editor.commands.focus('end'));
      enter(editor, model, [{ kind: how, text }]);
      act(() => {
        editor.view.someProp('handleKeyDown', (f) =>
          f(editor.view, new KeyboardEvent('keydown', { key: 'Enter' }))
        );
      });
      expect(onSubmit).toHaveBeenCalledWith(text);
      unmount();
      model.dispose();
    });
  }

  it('keeps the text of pasted formatted HTML', () => {
    const model = new PromptEditorModel();
    const { editor, unmount } = mount(model);
    act(() => {
      editor.commands.focus('end');
      editor.view.pasteHTML(
        '<p>run <code>npm test</code> <strong>now</strong> <em>please</em></p>'
      );
    });
    expect(model.getText()).toBe('run npm test now please');
    unmount();
    model.dispose();
  });
});

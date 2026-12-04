/** @vitest-environment jsdom */
/**
 * Property tests: the prompt editor sends exactly the text the user typed or pasted.
 *
 * Law, for every sequence of typed text, pasted plain text, line breaks (Shift+Enter), mentions,
 * slash commands, cursor moves and pastes over a selection (URLs among them), built from Markdown
 * delimiters (`, ``, ```, *, **, _, __, ~, ~~) mixed with words, URLs, spaces, tabs and line breaks
 * (pasted text also with blank lines, CRLF and lone CR), balanced or not, around and inside words,
 * against the real editor model attached to a real view (input, paste and clipboard handling run
 * as they do in the app):
 * - the serialized text equals what was entered at the cursor, with mentions and commands in their
 *   text form and every pasted line break (`\r\n` and `\r` included) as `\n`;
 * - undoing everything gives the empty prompt, and redoing everything gives that text again;
 * - a draft restored from its saved text serializes to that text.
 * The only change the editor makes is the documented one: trailing line breaks are dropped.
 *
 * Guards: #3661, inline code, bold, italic and strike marks dropped their delimiters; a URL pasted
 * over a selection became a link on the selection and was not sent; pasted blank lines merged.
 */
import { act, cleanup, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import fc from 'fast-check';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PromptEditor } from './prompt-editor';
import { PromptEditorModel } from './prompt-editor-model';
import { serializeDoc, serializeNode } from './serialize';
import type { MentionItem } from './types';

// One editor per test: the time limit follows the configured run count (agents/workflows/testing.md).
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
  '\t',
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
  'https://example.com/a_b',
];
const typed = fc
  .array(fc.constantFrom(...TOKENS, '\n'), { minLength: 1, maxLength: 8 })
  .map((parts) => parts.join(''));
const pasted = fc
  .array(fc.constantFrom(...TOKENS, '\n', '\n', '\r\n', '\r', '\n\n\n\n\n'), {
    minLength: 1,
    maxLength: 8,
  })
  .map((parts) => parts.join(''));
const url = fc.constantFrom('https://example.com/new', 'https://github.com/org/repo/issues/42');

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
  | { kind: 'command'; name: string }
  | { kind: 'move'; at: number }
  | { kind: 'paste-over'; at: number; to: number; text: string };
const fraction = fc.double({ min: 0, max: 1, noNaN: true });
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: typed.map((text) => ({ kind: 'type' as const, text })) },
  { weight: 3, arbitrary: pasted.map((text) => ({ kind: 'paste' as const, text })) },
  {
    weight: 1,
    arbitrary: fc.nat(MENTIONS.length - 1).map((index) => ({ kind: 'mention' as const, index })),
  },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom('review', 'fix_it')
      .map((name) => ({ kind: 'command' as const, name })),
  },
  { weight: 1, arbitrary: fraction.map((at) => ({ kind: 'move' as const, at })) },
  {
    weight: 2,
    arbitrary: fc
      .tuple(fraction, fraction, fc.oneof(url, pasted))
      .map(([at, to, text]) => ({ kind: 'paste-over' as const, at, to, text })),
  }
);

function mount(model: PromptEditorModel, onSubmit?: (text: string) => void) {
  const result = render(createElement(PromptEditor, { model, onSubmit }));
  const element = result.container.querySelector('[data-testid="prompt-editor"]');
  const editor = (element as HTMLElement & { editor: Editor }).editor;
  return { editor, unmount: result.unmount };
}

/** An empty prompt with no undo history, in the same editor and view. */
function reset(editor: Editor, model: PromptEditorModel) {
  act(() => {
    editor.view.updateState(
      EditorState.create({ schema: editor.schema, plugins: editor.state.plugins })
    );
    model.publish();
  });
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

/**
 * Every cursor position in text, with the length of the serialized text before it (paragraphs
 * joined by line breaks, without the trim of trailing ones that sending applies).
 */
function cursorPositions(editor: Editor): Array<{ pos: number; offset: number }> {
  const positions: Array<{ pos: number; offset: number }> = [];
  let offset = 0;
  editor.state.doc.forEach((block, blockPos, index) => {
    if (index > 0) offset += 1;
    const start = blockPos + 1;
    positions.push({ pos: start, offset });
    block.forEach((child, childPos) => {
      if (child.isText) {
        for (let k = 1; k <= child.text!.length; k++) {
          positions.push({ pos: start + childPos + k, offset: offset + k });
        }
      }
      offset += child.isText ? child.text!.length : serializeNode(child).length;
      if (!child.isText) positions.push({ pos: start + childPos + child.nodeSize, offset });
    });
  });
  return positions;
}

const lines = (text: string) => text.replace(/\r\n?/g, '\n');
const sent = (text: string) => text.replace(/\n+$/, '');

/** Runs the steps; returns the text they enter, at the cursor, as the user would expect it. */
function enter(editor: Editor, model: PromptEditorModel, steps: Step[]): string {
  let text = '';
  let cursor = 0;
  const insert = (added: string, from = cursor, to = cursor) => {
    text = text.slice(0, from) + added + text.slice(to);
    cursor = from + added.length;
  };
  act(() => {
    for (const s of steps) {
      if (s.kind === 'type') {
        typeText(editor, s.text);
        insert(s.text);
      } else if (s.kind === 'paste') {
        editor.view.pasteText(s.text);
        insert(lines(s.text));
      } else if (s.kind === 'mention') {
        model.insertMention(MENTIONS[s.index]!.item);
        insert(`${MENTIONS[s.index]!.text} `);
      } else if (s.kind === 'command') {
        editor.commands.insertContent([
          { type: 'slashCommand', attrs: { id: s.name, name: s.name } },
          { type: 'text', text: ' ' },
        ]);
        insert(`/${s.name} `);
      } else {
        const positions = cursorPositions(editor);
        const pick = (f: number) => positions[Math.floor(f * (positions.length - 1))]!;
        const [a, b] = s.kind === 'move' ? [pick(s.at), pick(s.at)] : [pick(s.at), pick(s.to)];
        const [from, to] = a.pos <= b.pos ? [a, b] : [b, a];
        editor.commands.setTextSelection({ from: from.pos, to: to.pos });
        if (s.kind === 'move') cursor = from.offset;
        else {
          editor.view.pasteText(s.text);
          insert(lines(s.text), from.offset, to.offset);
        }
      }
    }
  });
  return text;
}

describe('the prompt editor keeps typed and pasted text', () => {
  it(
    'sends what was typed or pasted, through undo and redo',
    () => {
      const model = new PromptEditorModel();
      const { editor, unmount } = mount(model);
      try {
        fc.assert(
          fc.property(fc.array(step, { minLength: 1, maxLength: 5 }), (steps) => {
            reset(editor, model);
            const expected = sent(enter(editor, model, steps));
            expect(model.getText()).toBe(expected);
            act(() => {
              while (editor.commands.undo());
            });
            expect(model.getText()).toBe('');
            act(() => {
              while (editor.commands.redo());
            });
            expect(model.getText()).toBe(expected);
          }),
          interrupt
        );
      } finally {
        unmount();
        model.dispose();
      }
    },
    timeout
  );

  it(
    'restores a saved draft text unchanged',
    () => {
      const model = new PromptEditorModel();
      const { unmount } = mount(model);
      try {
        fc.assert(
          fc.property(fc.array(typed, { maxLength: 4 }), (parts) => {
            const text = parts.join('');
            act(() => model.setText(text));
            expect(model.getText()).toBe(sent(text));
            // A draft opened in a new model: attached to an editor, its document is the text.
            const restored = new PromptEditorModel({ text });
            const view = mount(restored);
            try {
              expect(serializeDoc(view.editor.state.doc)).toBe(sent(text));
              act(() => restored.publish());
              expect(restored.getText()).toBe(sent(text));
            } finally {
              view.unmount();
              restored.dispose();
            }
          }),
          interrupt
        );
      } finally {
        unmount();
        model.dispose();
      }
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

  it('replaces a selected word with a pasted URL', () => {
    const model = new PromptEditorModel({ text: 'see foo please' });
    const { editor, unmount } = mount(model);
    act(() => {
      editor.commands.setTextSelection({ from: 5, to: 8 });
      editor.view.pasteText('https://github.com/org/repo/issues/42');
    });
    expect(model.getText()).toBe('see https://github.com/org/repo/issues/42 please');
    unmount();
    model.dispose();
  });

  it('keeps the blank lines of pasted paragraphs and the indentation of pasted code', () => {
    const model = new PromptEditorModel({ text: 'before  after' });
    const { editor, unmount } = mount(model);
    const pastedText = '\n\nfirst\n\nsecond\r\n\r\n\r\ndef f():\n\treturn 1\n    pass\n\n';
    act(() => {
      editor.commands.setTextSelection(8);
      editor.view.pasteText(pastedText);
    });
    expect(model.getText()).toBe(`before ${lines(pastedText)} after`);
    unmount();
    model.dispose();
  });

  /** A paste event as the system delivers it, with the clipboard's plain text and HTML. */
  function pasteEvent(text: string, html: string) {
    const data = {
      types: ['text/plain', 'text/html'],
      files: [],
      getData: (type: string) => (type === 'text/html' ? html : type === 'text/plain' ? text : ''),
    };
    return new ClipboardEvent('paste', {
      clipboardData: data as unknown as DataTransfer,
      bubbles: true,
      cancelable: true,
    });
  }

  it('pastes text copied from another app as its plain text, keeping blank lines', () => {
    const model = new PromptEditorModel();
    const { editor, unmount } = mount(model);
    const text = 'First with `npm test`.\n\nSecond.\n\nThird.';
    act(() => {
      editor.commands.focus('end');
      editor.view.dom.dispatchEvent(
        pasteEvent(
          text,
          '<p style="color: red">First with `npm test`.</p><p>Second.</p><p>Third.</p>'
        )
      );
    });
    expect(model.getText()).toBe(text);
    unmount();
    model.dispose();
  });

  it('pastes a copy from a prompt editor, mention included, as the same text', () => {
    const source = new PromptEditorModel({ text: 'see ' });
    const from = mount(source);
    act(() => {
      from.editor.commands.focus('end');
      source.insertMention(MENTIONS[0]!.item);
    });
    const { dom, text } = from.editor.view.serializeForClipboard(from.editor.state.doc.slice(0));
    from.unmount();
    const model = new PromptEditorModel();
    const { editor, unmount } = mount(model);
    act(() => {
      editor.commands.focus('end');
      editor.view.dom.dispatchEvent(pasteEvent(text, dom.innerHTML));
    });
    expect(model.getText()).toBe(source.getText());
    unmount();
    model.dispose();
    source.dispose();
  });

  it('keeps the text of pasted formatted HTML', () => {
    const model = new PromptEditorModel();
    const { editor, unmount } = mount(model);
    act(() => {
      editor.commands.focus('end');
      editor.view.pasteHTML(
        '<p>run <code>npm test</code> <strong>now</strong> <em>please</em> <u>u</u></p>' +
          '<p><a href="https://example.com">docs</a></p>'
      );
    });
    expect(model.getText()).toBe('run npm test now please u\ndocs');
    // Nothing in the box looks formatted, since no formatting is sent.
    expect(editor.view.dom.querySelector('code, strong, em, s, u, a')).toBeNull();
    unmount();
    model.dispose();
  });
});

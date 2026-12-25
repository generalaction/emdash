import type { ILink } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import {
  ActivationModifierTracker,
  FileLinkProvider,
  isActivationModifierPressed,
  isPrimaryMouseButton,
} from '@core/features/terminals/api/browser/pty/file-link-provider';
import { findFileLinks } from '@core/features/terminals/browser/pty/file-link-detection';

/** A row of cells like xterm's: wide characters take two, and the row is padded to the width. */
class MockBufferLine {
  readonly length: number;
  private readonly cells: Array<{ chars: string; width: number }>;

  constructor(
    text: string,
    readonly isWrapped = false,
    cols = 80
  ) {
    this.cells = Array.from(text).flatMap((chars) =>
      /\p{Script=Han}/u.test(chars)
        ? [
            { chars, width: 2 },
            { chars: '', width: 0 },
          ]
        : [{ chars, width: 1 }]
    );
    while (this.cells.length < cols) this.cells.push({ chars: '', width: 1 });
    this.length = this.cells.length;
  }

  getCell(index: number) {
    const cell = this.cells[index];
    return cell && { getChars: () => cell.chars, getWidth: () => cell.width };
  }

  translateToString(trimRight = false): string {
    let end = this.cells.length;
    while (trimRight && end > 0 && this.cells[end - 1]?.chars === '') {
      if (this.cells[end - 1]?.width === 0) break;
      end -= 1;
    }
    return this.cells
      .slice(0, end)
      .filter((cell) => cell.width > 0)
      .map((cell) => cell.chars || ' ')
      .join('');
  }
}

function makeBuffer(lines: MockBufferLine[]) {
  return {
    getLine(index: number): MockBufferLine | undefined {
      return lines[index];
    },
  };
}

describe('file link provider', () => {
  it('detects one path across wrapped terminal lines', () => {
    const buffer = makeBuffer([
      new MockBufferLine('error in src/renderer/lib/pty/file-link-'),
      new MockBufferLine('provider.ts', true),
    ]);

    expect(findFileLinks(buffer, 1)).toEqual([
      {
        range: {
          start: { x: 10, y: 1 },
          end: { x: 11, y: 2 },
        },
        text: 'src/renderer/lib/pty/file-link-provider.ts',
        isExternal: false,
      },
    ]);
    expect(findFileLinks(buffer, 2)[0]?.text).toBe('src/renderer/lib/pty/file-link-provider.ts');
  });

  it('detects one path split by adjacent hard line breaks', () => {
    const buffer = makeBuffer([
      new MockBufferLine(
        '  Local agents do not use the terminal shell resolver at all. In src/main/core/',
        false,
        79
      ),
      new MockBufferLine(
        '  conversations/impl/local-conversation.ts:140, agent sessions call resolveLocalPtySpawn'
      ),
    ]);

    const expectedFirstLineLink = {
      range: {
        start: { x: 66, y: 1 },
        end: { x: 79, y: 1 },
      },
      text: 'src/main/core/conversations/impl/local-conversation.ts',
      isExternal: false,
    };
    const expectedSecondLineLink = {
      range: {
        start: { x: 3, y: 2 },
        end: { x: 42, y: 2 },
      },
      text: 'src/main/core/conversations/impl/local-conversation.ts',
      isExternal: false,
    };
    expect(findFileLinks(buffer, 1)).toEqual([expectedFirstLineLink]);
    expect(findFileLinks(buffer, 2)).toEqual([expectedSecondLineLink]);
  });

  it.each([
    { rows: ['src/a.ts', 'src/b.ts'], links: ['src/a.ts', 'src/b.ts'] },
    { rows: ['src/', 'lib.ts'], links: [undefined, undefined] },
  ])('does not join one-path-per-line output: $rows', ({ rows, links }) => {
    const buffer = makeBuffer(rows.map((row) => new MockBufferLine(row)));

    expect(rows.map((_, index) => findFileLinks(buffer, index + 1)[0]?.text)).toEqual(links);
  });

  it('path after CJK text maps to cell columns', () => {
    const buffer = makeBuffer([new MockBufferLine('中文 src/a.ts')]);

    expect(findFileLinks(buffer, 1)).toEqual([
      {
        range: { start: { x: 6, y: 1 }, end: { x: 13, y: 1 } },
        text: 'src/a.ts',
        isExternal: false,
      },
    ]);
  });

  it('wrapped path after CJK text maps to cell columns on both rows', () => {
    const buffer = makeBuffer([
      new MockBufferLine('中文 src/main/', false, 14),
      new MockBufferLine('a.ts 中文', true, 14),
    ]);
    const link = {
      range: { start: { x: 6, y: 1 }, end: { x: 4, y: 2 } },
      text: 'src/main/a.ts',
      isExternal: false,
    };

    expect(findFileLinks(buffer, 1)).toEqual([link]);
    expect(findFileLinks(buffer, 2)).toEqual([link]);
  });

  it('does not join unrelated hard line breaks', () => {
    const buffer = makeBuffer([
      new MockBufferLine('  See src/main/core/'),
      new MockBufferLine('  for more implementation details.'),
    ]);

    expect(findFileLinks(buffer, 1)).toEqual([]);
    expect(findFileLinks(buffer, 2)).toEqual([]);
  });

  it('does not join backward from the middle of a wrapped line chain', () => {
    const buffer = makeBuffer([
      new MockBufferLine('src/foo/'),
      new MockBufferLine('bar/', true),
      new MockBufferLine('  baz.ts'),
    ]);

    expect(findFileLinks(buffer, 3)).toEqual([]);
  });

  it('classifies absolute and home-relative paths as external', () => {
    const buffer = makeBuffer([
      new MockBufferLine('open /tmp/output/report.md and ~/notes/todo.md'),
    ]);

    expect(findFileLinks(buffer, 1)).toEqual([
      {
        range: {
          start: { x: 6, y: 1 },
          end: { x: 26, y: 1 },
        },
        text: '/tmp/output/report.md',
        isExternal: true,
      },
      {
        range: {
          start: { x: 32, y: 1 },
          end: { x: 46, y: 1 },
        },
        text: '~/notes/todo.md',
        isExternal: true,
      },
    ]);
  });

  it('keeps URL paths delegated to the web links addon', () => {
    const buffer = makeBuffer([new MockBufferLine('see https://example.com/src/file.ts')]);

    expect(findFileLinks(buffer, 1)).toEqual([]);
  });

  // 01a19136f8, link-detection half: a path inside a URL's query or fragment (after `=`, `#`,
  // `,`) escaped the lookbehind and was linkified as a workspace file. Its openPath home-jail
  // and external-preview-tab halves are not tested here.
  it.each([
    'see https://example.com/view?path=src/file.ts',
    'open http://localhost:3000/#/src/routes/index.tsx now',
    'compare https://example.com/a,lib/util/helpers.js',
  ])('does not linkify a path embedded in a URL: %s', (line) => {
    expect(findFileLinks(makeBuffer([new MockBufferLine(line)]), 1)).toEqual([]);
  });

  it('requires Command on macOS and Control elsewhere', () => {
    expect(isActivationModifierPressed({ metaKey: true, ctrlKey: false }, true)).toBe(true);
    expect(isActivationModifierPressed({ metaKey: false, ctrlKey: true }, true)).toBe(false);
    expect(isActivationModifierPressed({ metaKey: false, ctrlKey: true }, false)).toBe(true);
    expect(isActivationModifierPressed({ metaKey: true, ctrlKey: false }, false)).toBe(false);
    expect(isActivationModifierPressed({ metaKey: true, ctrlKey: true }, true)).toBe(false);
    expect(isActivationModifierPressed({ metaKey: true, ctrlKey: true }, false)).toBe(false);
  });

  it('only treats the primary mouse button as link activation', () => {
    expect(isPrimaryMouseButton({ button: 0 })).toBe(true);
    expect(isPrimaryMouseButton({ button: 1 })).toBe(false);
    expect(isPrimaryMouseButton({ button: 2 })).toBe(false);
  });

  it('clears initial underline decorations from mouse events without the modifier', () => {
    const tracker = new ActivationModifierTracker(true);

    expect(tracker.update({ metaKey: true, ctrlKey: false })).toBe(true);
    expect(tracker.decorations()).toEqual({ pointerCursor: true, underline: true });

    expect(tracker.update({ metaKey: false, ctrlKey: false })).toBe(false);
    expect(tracker.decorations()).toEqual({ pointerCursor: false, underline: false });
  });

  it('updates hovered decorations when the modifier changes without mouse movement', () => {
    const tracker = new ActivationModifierTracker(true);
    const decorations = tracker.decorations();

    tracker.hover(decorations, { metaKey: true, ctrlKey: false });
    expect(decorations).toEqual({ pointerCursor: true, underline: true });

    tracker.update({ metaKey: false, ctrlKey: false });
    expect(decorations).toEqual({ pointerCursor: false, underline: false });
  });

  it('only opens links when the activation modifier is pressed', () => {
    const openedFiles: string[] = [];
    const openedExternal: string[] = [];
    const buffer = makeBuffer([new MockBufferLine('open ./src/app.ts and /tmp/report.md')]);
    const provider = new FileLinkProvider(
      { buffer: { active: buffer } } as never,
      (filePath) => openedFiles.push(filePath),
      (filePath) => openedExternal.push(filePath),
      new ActivationModifierTracker(true)
    );

    let links: ILink[] = [];
    provider.provideLinks(1, (providedLinks) => {
      links = providedLinks ?? [];
    });

    const relativeLink = links[0]!;
    relativeLink.activate(
      { button: 0, metaKey: false, ctrlKey: false } as MouseEvent,
      relativeLink.text
    );
    relativeLink.activate(
      { button: 2, metaKey: true, ctrlKey: false } as MouseEvent,
      relativeLink.text
    );
    relativeLink.activate(
      { button: 0, metaKey: true, ctrlKey: false } as MouseEvent,
      relativeLink.text
    );

    const externalLink = links[1]!;
    externalLink.activate(
      { button: 0, metaKey: false, ctrlKey: false } as MouseEvent,
      externalLink.text
    );
    externalLink.activate(
      { button: 2, metaKey: true, ctrlKey: false } as MouseEvent,
      externalLink.text
    );
    externalLink.activate(
      { button: 0, metaKey: true, ctrlKey: false } as MouseEvent,
      externalLink.text
    );

    expect(openedFiles).toEqual(['src/app.ts']);
    expect(openedExternal).toEqual(['/tmp/report.md']);
  });
});

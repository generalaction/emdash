/**
 * @vitest-environment jsdom
 */
// Law: for every clipboard (file and string items, specific, generic or empty MIME types, any
// names, with or without text), pasting into an enabled composer hands every image file to the
// host exactly once and in clipboard order, and cancels the browser's default paste only when
// there is an image and no text to insert. A disabled composer ignores the paste.
//
// Guards 0f8bac7074 (#2862): pasting a clipboard image did nothing; only drag and drop attached
// images. The other commits of #2862 (a9bb2dbecb, c25ca2cbb6, 2a16d3b7b2, bb3ea2d122,
// 51ed5e0fb7) were regressions caught before release, within the same pull request; the law
// checks the behaviour #2862 shipped (generic MIME types, mixed types, shared stems, text kept,
// disabled composer).
import { cleanup, fireEvent, render } from '@testing-library/react';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../prompt-editor/prompt-editor', () => ({
  PromptEditor: () => <div data-testid="prompt-editor" />,
}));

import { ChatComposer } from './index';

type Item =
  | { kind: 'string'; type: string }
  | { kind: 'file'; itemType: string; fileType: string; name: string };

const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'svg', 'tif', 'PNG'];
const OTHER_EXTENSIONS = ['txt', 'pdf', 'json', 'png.txt', ''];
const stem = fc.constantFrom('image', 'Screenshot 2026', 'a', 'clip');

const fileItem: fc.Arbitrary<Item> = fc.record({
  kind: fc.constant('file' as const),
  itemType: fc.constantFrom(
    '',
    'image/png',
    'image/jpeg',
    'image/heic',
    'application/octet-stream',
    'text/plain'
  ),
  fileType: fc.constantFrom(
    '',
    'image/png',
    'image/webp',
    'application/octet-stream',
    'text/plain'
  ),
  name: fc
    .tuple(stem, fc.constantFrom(...IMAGE_EXTENSIONS, ...OTHER_EXTENSIONS))
    .map(([base, ext]) => (ext ? `${base}.${ext}` : base)),
});
const stringItem: fc.Arbitrary<Item> = fc.record({
  kind: fc.constant('string' as const),
  type: fc.constantFrom('text/plain', 'text/html', 'application/x-custom'),
});

/** The obligation as the fixes state it, written independently of the component. */
function isImage(item: Extract<Item, { kind: 'file' }>): boolean {
  const mime = (item.itemType || item.fileType).toLowerCase();
  if (mime.startsWith('image/')) return true;
  const ext = item.name.includes('.') ? item.name.slice(item.name.lastIndexOf('.') + 1) : '';
  return [
    'avif',
    'bmp',
    'gif',
    'heic',
    'heif',
    'jpg',
    'jpeg',
    'png',
    'svg',
    'tif',
    'tiff',
    'webp',
  ].includes(ext.toLowerCase());
}

function clipboard(items: Item[]) {
  const files = items.map((item) =>
    item.kind === 'file' ? new File(['x'], item.name, { type: item.fileType }) : null
  );
  return {
    files,
    data: {
      items: items.map((item, index) =>
        item.kind === 'file'
          ? { kind: 'file', type: item.itemType, getAsFile: () => files[index] }
          : { kind: 'string', type: item.type, getAsFile: () => null }
      ),
      types: [...new Set(items.map((item) => (item.kind === 'file' ? 'Files' : item.type)))],
      files: files.filter((file): file is File => file !== null),
      getData: () => '',
    },
  };
}

describe('ChatComposer paste (property)', () => {
  const dropped = vi.fn<(files: File[]) => void>();
  let target: HTMLElement;
  let disabledTarget: HTMLElement;

  beforeAll(() => {
    const enabled = render(<ChatComposer onSubmit={() => {}} onImageFilesDropped={dropped} />);
    target = enabled.getAllByTestId('prompt-editor')[0]!;
    const disabled = render(
      <ChatComposer disabled onSubmit={() => {}} onImageFilesDropped={dropped} />
    );
    disabledTarget = disabled.getAllByTestId('prompt-editor')[1]!;
  });

  afterAll(cleanup);

  it('for every clipboard, an enabled composer hands over each image file exactly once and in order, and keeps the default paste whenever there is text', () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(fileItem, fileItem, stringItem), { maxLength: 6 }), (items) => {
        dropped.mockClear();
        const { files, data } = clipboard(items);
        const notCancelled = fireEvent.paste(target, { clipboardData: data });

        const expected = items.flatMap((item, index) =>
          item.kind === 'file' && isImage(item) ? [files[index]!] : []
        );
        const hasText = items.some(
          (item) => item.kind === 'string' && item.type.startsWith('text/')
        );
        if (expected.length === 0) {
          expect(dropped).not.toHaveBeenCalled();
          expect(notCancelled).toBe(true);
        } else {
          expect(dropped).toHaveBeenCalledTimes(1);
          // Same File objects, same order: none dropped, merged or duplicated.
          expect(dropped.mock.calls[0]![0]).toEqual(expected);
          dropped.mock.calls[0]![0].forEach((file, index) => expect(file).toBe(expected[index]));
          expect(notCancelled, 'default paste kept iff there is text').toBe(hasText);
        }
      })
    );
  });

  it('for every clipboard, a disabled composer hands over nothing and keeps the default paste', () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(fileItem, stringItem), { maxLength: 6 }), (items) => {
        dropped.mockClear();
        const notCancelled = fireEvent.paste(disabledTarget, {
          clipboardData: clipboard(items).data,
        });
        expect(dropped).not.toHaveBeenCalled();
        expect(notCancelled).toBe(true);
      })
    );
  });
});

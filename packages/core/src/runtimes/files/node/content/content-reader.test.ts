import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RootPathPolicy } from '#runtimes/files/node/fs/path-policy';
import { makeRoot as makeTempRoot, relativePath } from '#runtimes/files/node/testing/paths';
import { ContentReader } from './content-reader';

describe('ContentReader', () => {
  it('classifies EOL, over-limit, binary content, and unavailable files', async () => {
    const root = await makeRoot();
    await writeFile(path.join(root, 'text.txt'), 'a\r\nb\r\n');
    await writeFile(path.join(root, 'binary.bin'), new Uint8Array([1, 0, 2]));
    await writeFile(
      path.join(root, 'bom-binary.bin'),
      new Uint8Array([0xef, 0xbb, 0xbf, ...Buffer.from('title'), 0, ...Buffer.from('rest')])
    );
    await writeFile(path.join(root, 'invalid-utf8.bin'), new Uint8Array([0xc3, 0x28]));
    const paths = new RootPathPolicy(root);

    await expect(new ContentReader(paths, 4).read(relativePath('text.txt'))).resolves.toEqual({
      kind: 'too-large',
      path: 'text.txt',
      byteSize: 6,
      limit: 4,
    });
    await expect(new ContentReader(paths).read(relativePath('text.txt'))).resolves.toMatchObject({
      kind: 'text',
      content: 'a\r\nb\r\n',
      eol: 'crlf',
      byteSize: 6,
    });
    await expect(new ContentReader(paths).read(relativePath('binary.bin'))).resolves.toMatchObject({
      kind: 'binary',
      byteSize: 3,
    });
    await expect(
      new ContentReader(paths).read(relativePath('bom-binary.bin'))
    ).resolves.toMatchObject({ kind: 'binary', byteSize: 13 });
    await expect(
      new ContentReader(paths).read(relativePath('invalid-utf8.bin'))
    ).resolves.toMatchObject({ kind: 'binary', byteSize: 2 });
    await expect(new ContentReader(paths).read(relativePath('missing.txt'))).resolves.toMatchObject(
      {
        kind: 'unavailable',
        code: 'not-found',
      }
    );
  });
});

const makeRoot = () => makeTempRoot('emdash-content-reader-');

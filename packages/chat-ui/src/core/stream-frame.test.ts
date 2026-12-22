/** @vitest-environment jsdom */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { captureStreamSnapshot, createParseCaches } from './caches';
import { parseMarkdownToBlocks } from './markdown/parse';

const cases: Record<string, [string, number]> = {
  paragraph: [
    Array.from({ length: 250 }, (_, i) => `M${i + 1}: the lazy dog sleeps`).join('\n'),
    64,
  ],
  table: [
    '| N | Square |\n| --- | --- |\n' +
      Array.from({ length: 250 }, (_, i) => `| ${i} | ${i * i} |`).join('\n'),
    256,
  ],
  mixed: ['Intro *with\nemphasis*\n---\n\n> quote\n> - a\n>   - b\n\n1. one\n\n2. two\n\n`end`', 1],
  fences: ['a\n\n```ts\nconst n = 1;\n\n```\n```js\n2\n```\n~~~\nunclosed\n\nstill code', 3],
  crlf: ['hello\r\nworld\r\n\r\n| A | B |\r\n|:-|--:|\r\n| 😀 | é |\r\n', 1],
  surrogate: ['👩‍💻 **é水** [go](https://example.com)\n`🦊`', 1],
  longLine: ['Z'.repeat(16_384) + ' **末**', 1024],
  syntax: ['[a][ref]\n\n[ref]: /first\n\ntext\n\n````\n```\n\n````\nfinal', 5],
};

// Digest every ordered prefix, not just the final blocks. Snapshots recorded
// against the original eager parser before splitting ingestion from presentation.
describe('streaming block snapshots', () => {
  for (const [name, [text, chunk]] of Object.entries(cases)) {
    it(name, () => {
      const cache = createParseCaches();
      const deferred = createParseCaches();
      const hash = createHash('sha256');
      let group: Array<() => void> = [];
      for (let n = 0; n < text.length; n += chunk) {
        const prefix = text.slice(0, n + chunk);
        const expected = cache.parseBlocksStreaming('m', prefix);
        hash.update(JSON.stringify(expected) + '\n');
        const snapshot = captureStreamSnapshot(deferred, 'm', prefix);
        expect(snapshot.settled).toBe(cache.settledBlockCount('m'));
        group.push(() => expect(snapshot.read()).toEqual(expected));
        if (group.length === 4 || n + chunk >= text.length) {
          // Read AFTER later deliveries have advanced the same cache.
          for (const compare of group.reverse()) compare();
          group = [];
        }
      }
      expect(hash.digest('hex')).toMatchSnapshot();
      expect(cache.parseBlocks('m', text)).toEqual(parseMarkdownToBlocks('m', text));
      expect(deferred.parseBlocks('m', text)).toEqual(parseMarkdownToBlocks('m', text));
    });
  }
});

/**
 * Property tests for the chat-ui markdown parser (parseMarkdownToBlocks): parsing never throws,
 * and no visible message text is lost (references resolve to their first definition, `$` prose,
 * inline `$$` math and literal HTML/XML come back as text equal to their source).
 *
 * Guards: 84f6d2a5b3 (#3049) reference-style links and images keep their text and URL
 * Guards: 6414cb4b29 (#3049) a duplicated reference definition resolves to the first one
 * Guards: 0c37a3c1cb (#3180, the `singleDollarTextMath: false` part) prose between single dollar
 *   signs is not parsed as math; its inline-math rendering hunk was replaced by 5197a5f025
 * Guards: 5197a5f025 (#3180) inline $$ math source survives as one wrapping text run
 * Guards: d60d86e981 (#3313) literal HTML and XML message content survives as prose text
 *
 * Runs in jsdom because parse.ts → remark-parse → decode-named-character-reference
 * accesses document at module load time.
 *
 * @vitest-environment jsdom
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Block, InlineRun, InlineText, ProseBlock } from './document';
import { parseMarkdownToBlocks } from './parse';

const runText = (run: InlineRun): string =>
  run.kind === 'break' ? '\n' : run.kind === 'mention' ? run.label : run.text;

const proseText = (blocks: Block[]): string =>
  blocks
    .filter((block): block is ProseBlock => block.kind === 'prose')
    .map((block) => block.runs.map(runText).join(''))
    .join('\n\n');

const firstProseRuns = (markdown: string): InlineRun[] =>
  parseMarkdownToBlocks('m', markdown).find((b): b is ProseBlock => b.kind === 'prose')?.runs ?? [];

const lower = 'abcdefghijklmnopqrstuvwxyz';
const word = fc.string({ unit: fc.constantFrom(...lower.split('')), minLength: 1, maxLength: 8 });
const words = (maxLength: number) =>
  fc.array(word, { minLength: 1, maxLength }).map((parts) => parts.join(' '));

/** A word whose letters may change case between two spellings of the same label. */
const casedLabel = fc
  .array(fc.tuple(fc.constantFrom(...`${lower}0123456789`.split('')), fc.boolean(), fc.boolean()), {
    minLength: 1,
    maxLength: 10,
  })
  .map((chars) => ({
    first: chars.map(([c, up]) => (up ? c.toUpperCase() : c)).join(''),
    second: chars.map(([c, , up]) => (up ? c.toUpperCase() : c)).join(''),
  }));

const urlPair = fc
  .tuple(word, word, fc.nat({ max: 999 }))
  .map(([host, path, n]) => [`https://${host}.first/${path}${n}`, `https://${host}.second/${n}`]);

describe('parseMarkdownToBlocks properties', () => {
  it('for every input over a markdown-heavy alphabet, parsing terminates without throwing', () => {
    const unit = fc.constantFrom(
      ...'[]()!<>/@#*_~`$\\|-+=:.\n \t&;"\'x1'.split(''),
      '$$',
      '```',
      '\\(',
      '\\[',
      '<x-a>',
      '</x-a>',
      'é',
      '🔧'
    );
    fc.assert(
      fc.property(fc.string({ unit, maxLength: 80 }), (markdown) => {
        expect(Array.isArray(parseMarkdownToBlocks('m', markdown))).toBe(true);
      })
    );
  });

  it(
    'for every reference (full, collapsed, shortcut or image) to a label defined twice under ' +
      'case-variant spellings, the reference keeps its text and links to the first definition',
    () => {
      fc.assert(
        fc.property(
          casedLabel,
          urlPair,
          words(3),
          fc.constantFrom('full', 'collapsed', 'shortcut', 'image'),
          fc.boolean(),
          (label, [firstUrl, secondUrl], text, form, definitionsFirst) => {
            const reference =
              form === 'full'
                ? `[${text}][${label.first}]`
                : form === 'collapsed'
                  ? `[${label.first}][]`
                  : form === 'shortcut'
                    ? `[${label.first}]`
                    : `![${text}][${label.first}]`;
            const definitions = `[${label.first}]: ${firstUrl}\n[${label.second}]: ${secondUrl}`;
            const markdown = definitionsFirst
              ? `${definitions}\n\nSee ${reference} now.`
              : `See ${reference} now.\n\n${definitions}`;
            const linked = firstProseRuns(markdown).filter(
              (run): run is InlineText => run.kind === 'text' && run.href !== undefined
            );
            const expectedText = form === 'full' || form === 'image' ? text : label.first;
            expect(linked.map((run) => [run.text, run.href])).toEqual([[expectedText, firstUrl]]);
          }
        )
      );
    }
  );

  it(
    'for every paragraph of words and single-dollar amounts, the paragraph is one text run ' +
      'equal to its source',
    () => {
      const token = fc.oneof(
        word,
        fc.nat({ max: 99_999 }).map((n) => `$${n}`),
        word.map((w) => `$${w}`)
      );
      fc.assert(
        fc.property(fc.array(token, { minLength: 2, maxLength: 10 }), (tokens) => {
          const source = `a ${tokens.join(' ')}`;
          expect(firstProseRuns(source)).toEqual([{ kind: 'text', text: source }]);
        })
      );
    }
  );

  it(
    'for every inline $$ formula between words, the paragraph is one text run holding the ' +
      'source with the formula newlines flattened',
    () => {
      // Tokens start with a letter or backslash so no formula line reads as a block marker
      // (a lone `=` or `-` line would turn the paragraph into a setext heading).
      const mathToken = fc
        .tuple(
          fc.oneof(
            word,
            word.map((w) => `\\${w}`)
          ),
          fc.string({ unit: fc.constantFrom(...'0123^_{}+=-()'.split('')), maxLength: 4 })
        )
        .map(([head, tail]) => `${head}${tail}`);
      const formula = fc
        .array(fc.tuple(mathToken, fc.constantFrom(' ', '\n', ' \n ')), {
          minLength: 1,
          maxLength: 8,
        })
        .map((parts) =>
          parts
            .map(([tokenText, gap], index) => (index === 0 ? tokenText : `${gap}${tokenText}`))
            .join('')
        );
      fc.assert(
        fc.property(words(4), formula, words(4), (before, math, after) => {
          const source = `${before} $$${math}$$ ${after}`;
          const flattened = `${before} $$${math.replace(/\s*\n\s*/g, ' ')}$$ ${after}`;
          expect(firstProseRuns(source)).toEqual([{ kind: 'text', text: flattened }]);
        })
      );
    }
  );

  it(
    'for every message of custom XML elements, comments and words without blank lines, the ' +
      'prose text of the parsed blocks equals the source up to block separators',
    () => {
      const tagName = fc
        .tuple(word, word)
        .map(([a, b]) => `${a}-${b}`)
        .filter((name) => /^[a-z]/.test(name));
      const attribute = fc.tuple(word, words(2)).map(([name, value]) => ` data-${name}="${value}"`);
      const node: fc.Arbitrary<string> = fc.letrec<{ node: string }>((tie) => ({
        node: fc.oneof(
          { depthSize: 'small', withCrossShrink: true },
          words(4),
          words(3).map((text) => `<!-- ${text} -->`),
          fc.tuple(tagName, fc.option(attribute, { nil: '' })).map(([t, a]) => `<${t}${a} />`),
          fc
            .tuple(
              tagName,
              fc.option(attribute, { nil: '' }),
              fc.array(tie('node'), { maxLength: 3 }),
              fc.constantFrom('', '\n')
            )
            .map(([t, a, children, sep]) =>
              children.length === 0
                ? `<${t}${a}></${t}>`
                : `<${t}${a}>${sep}${children.join(sep)}${sep}</${t}>`
            )
        ),
      })).node;
      const message = fc
        .tuple(tagName, fc.array(node, { minLength: 1, maxLength: 4 }), fc.constantFrom('', '\n'))
        .map(([t, children, sep]) => `<${t}>${sep}${children.join(sep)}${sep}</${t}>`);
      fc.assert(
        fc.property(message, (source) => {
          const blocks = parseMarkdownToBlocks('m', source);
          expect(blocks.every((block) => block.kind === 'prose')).toBe(true);
          // A comment line may start its own block; block separators are not source text.
          expect(proseText(blocks).replace(/\n+/g, '\n')).toBe(source);
        })
      );
    }
  );
});

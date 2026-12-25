/**
 * parse.test.ts — unit tests for the remark-based markdown parser.
 *
 * Covers:
 *  - Bracket @[label](target) form (new canonical form for file mentions)
 *  - Bare @token form (legacy agent output, still supported)
 *  - AT_BARE_PATTERN trailing-dot stripping
 *  - /command slash tokens
 *  - Rule, blockquote, and block structural tests
 *
 * Runs in jsdom because parse.ts → remark-parse → decode-named-character-reference
 * accesses document at module load time.
 *
 * @vitest-environment jsdom
 */

import { stringifyMention } from '@emdash/shared/markdown';
import { describe, expect, it } from 'vitest';
import type { CommandProvider } from './command-provider';
import type { InlineMention, InlineRun, InlineText, ProseBlock, RuleBlock } from './document';
import type { MentionProvider } from './mention-provider';
import { parseMarkdownToBlocks } from './parse';
import { blockPlainText } from './plain-text';

// Stub provider that resolves any token it receives as a 'file' mention so
// every matched token becomes a pill without needing a registry of known paths.
const echoProvider: MentionProvider = {
  resolve: (token) => ({ id: token, label: token, kind: 'file' }),
};

const nullProvider: MentionProvider = { resolve: () => null };

function firstProseRuns(text: string, mentionProvider?: MentionProvider): InlineRun[] {
  const blocks = parseMarkdownToBlocks('t', text, mentionProvider ?? echoProvider);
  const prose = blocks.find((b): b is ProseBlock => b.kind === 'prose');
  return prose?.runs ?? [];
}

/** Display labels (m.name ?? m.label) of mention runs. */
function mentionLabels(runs: InlineRun[]): string[] {
  return runs.filter((r): r is InlineMention => r.kind === 'mention').map((r) => r.label);
}

/** Stable ids (target path) of mention runs. */
function mentionIds(runs: InlineRun[]): Array<string | undefined> {
  return runs.filter((r): r is InlineMention => r.kind === 'mention').map((r) => r.id);
}

function textSegments(runs: InlineRun[]): string[] {
  return runs.filter((r): r is InlineText => r.kind === 'text').map((r) => r.text);
}

// ── Bracket @[label](target) form ─────────────────────────────────────────────

describe('bracket @[label](target) mention form', () => {
  it('resolves @[file.ts](/path/to/file.ts) to a single mention run', () => {
    const runs = firstProseRuns('@[file.ts](/path/to/file.ts)');
    expect(mentionLabels(runs)).toEqual(['file.ts']);
    expect(mentionIds(runs)).toEqual(['/path/to/file.ts']);
    // No stray text runs
    expect(textSegments(runs).filter((t) => t.trim())).toHaveLength(0);
  });

  it('resolves a bracket mention with angle-bracket destination (path with spaces)', () => {
    const runs = firstProseRuns('@[a](<path with spaces/a.ts>)');
    expect(mentionLabels(runs)).toEqual(['a']);
    expect(mentionIds(runs)).toEqual(['path with spaces/a.ts']);
  });

  it('resolves an absolute path with spaces using angle brackets', () => {
    const runs = firstProseRuns('@[foo.ts](</Users/me/My Project/foo.ts>)');
    expect(mentionLabels(runs)).toEqual(['foo.ts']);
    expect(mentionIds(runs)).toEqual(['/Users/me/My Project/foo.ts']);
  });

  it('resolves a bracket mention preceded by prose text', () => {
    const runs = firstProseRuns('See @[foo.ts](/path/foo.ts) for details');
    expect(mentionLabels(runs)).toEqual(['foo.ts']);
    expect(mentionIds(runs)).toEqual(['/path/foo.ts']);
    expect(textSegments(runs).some((t) => t.includes('See'))).toBe(true);
    expect(textSegments(runs).some((t) => t.includes('for details'))).toBe(true);
  });

  it('resolves a bare and a bracket mention in the same paragraph', () => {
    const runs = firstProseRuns('Look at @src/foo.ts and @[bar.ts](/path/bar.ts)');
    expect(mentionLabels(runs)).toEqual(['src/foo.ts', 'bar.ts']);
    expect(mentionIds(runs)).toEqual(['src/foo.ts', '/path/bar.ts']);
  });

  it('still folds bracket form when provider returns null (bracket = explicitly authored)', () => {
    const runs = firstProseRuns('@[file.ts](/path/to/file.ts)', nullProvider);
    // The fold always happens for bracket form regardless of provider resolution
    expect(runs.filter((r) => r.kind === 'mention')).toHaveLength(1);
    expect(mentionLabels(runs)).toEqual(['file.ts']);
  });

  it('reads back the file name the composer wrote as the label', () => {
    for (const label of ['__init__.py', '*star*.ts', 'a`b`.ts', 'x&amp;y.ts', '[id].tsx']) {
      const target = `src/${label}`;
      const runs = firstProseRuns(stringifyMention({ label, target, kind: 'file' }), nullProvider);
      expect(mentionLabels(runs)).toEqual([label]);
    }
  });

  it('reads back targets that needed angle-bracket escaping', () => {
    for (const target of ['/my dir/a>b.ts', 'C:\\Users\\me\\main.ts']) {
      const runs = firstProseRuns(
        stringifyMention({ label: 'main.ts', target, kind: 'file' }),
        nullProvider
      );
      expect(mentionIds(runs)).toEqual([target]);
    }
  });

  it('resolves the exact file destinations written by the composer', () => {
    const targets = [
      'src/x&amp;y.ts',
      'src/x&y.ts',
      'a&amp;b/main.ts',
      'src/x&#38;y.ts',
      'a b/(v2)/x&#x26;y.ts',
      String.raw`src\x&amp;y.ts`,
      String.raw`a&amp;b\.env`,
    ];
    const text = targets
      .map((target) =>
        stringifyMention({ label: target.split(/[\\/]/).at(-1) ?? target, target, kind: 'file' })
      )
      .join(' ');
    const resolved: string[] = [];
    const runs = firstProseRuns(text, {
      resolve(token) {
        resolved.push(token);
        return { id: token, label: token, name: 'override', kind: 'file' };
      },
    });
    expect(resolved).toEqual(targets);
    expect(mentionIds(runs)).toEqual(targets);
    expect(mentionLabels(runs)).toEqual(targets.map(() => 'override'));
  });

  it.each([
    ['@[x&amp;y.ts](src/x&amp;y.ts "title")', 'src/x&y.ts'],
    ['@[x&amp;y.ts](<src/x&amp;y.ts> "")', 'src/x&y.ts'],
    ['@[x&amp;y.ts][ref]\n\n[ref]: src/x&amp;y.ts', 'src/x&y.ts'],
    ['@[alias](src/x&amp;y.ts)', 'src/x&y.ts'],
    ['@[x&amp;y.ts](https://example.invalid/x&amp;y.ts)', 'https://example.invalid/x&y.ts'],
    ['@[x&amp;y.ts](issue:test:x&amp;y.ts)', 'issue:test:x&y.ts'],
    ['@[context&#58;diff-comments](context&#58;diff-comments)', 'context:diff-comments'],
    [String.raw`@[x&amp;y.ts](a\_b/x&amp;y.ts)`, 'a_b/x&y.ts'],
    [String.raw`@[a_b.ts](src/a\_b.ts)`, 'src/a_b.ts'],
  ])('keeps the Markdown destination for %s', (text, expected) => {
    expect(mentionIds(firstProseRuns(text))).toEqual([expected]);
  });

  it.each([
    'src/a>b&amp;c.ts',
    'a<b/main&amp;x.ts',
    "dir[&amp;] <v2>/O'Brien [x&#38;]>(1).ts",
    String.raw`src\x&amp;y.ts`,
    String.raw`a&amp;b\.env`,
    String.raw`src/a\x&amp;y.ts`,
    String.raw`a\b&amp;c/main.ts`,
    String.raw`a\<[&amp;]/x\>[&#x26;].ts`,
  ])('preserves the picker basename and literal destination for %s', (target) => {
    const label = target.slice(target.lastIndexOf('/') + 1);
    const text = stringifyMention({ label, target, kind: 'file' });
    const runs = firstProseRuns(text, nullProvider);
    expect(mentionIds(runs)).toEqual([target]);
    expect(mentionLabels(runs)).toEqual([label]);
  });

  it('keeps file destinations separate across adjacent mentions and lines', () => {
    const text = '@[a&amp;b](src/a&amp;b)@[next](dir&amp;x/next)\n@[last](last)';
    expect(mentionIds(firstProseRuns(text))).toEqual(['src/a&amp;b', 'dir&amp;x/next', 'last']);
  });

  it.each([
    [String.raw`@[x&amp;y.ts](<src/a\\x&amp;y.ts>)`, String.raw`src/a\x&y.ts`],
    ['@[x&amp;y.ts](<src/x&amp;y.ts>)', 'src/x&y.ts'],
    ['@[x&amp;y.ts](../src/x&amp;y.ts)', '../src/x&y.ts'],
    ['@[x&amp;y.ts](//example.invalid/x&amp;y.ts)', '//example.invalid/x&y.ts'],
  ])('leaves non-picker Markdown unchanged for %s', (text, expected) => {
    expect(mentionIds(firstProseRuns(text))).toEqual([expected]);
  });

  it.each([String.raw`src/a\plain.ts`, String.raw`a\b/main.ts`, String.raw`x\y&z.ts`])(
    'marks only the full picker spelling of %s before display overrides',
    (target) => {
      const spell = (label: string) => stringifyMention({ label, target, kind: 'file' });
      const file = spell(target.slice(target.lastIndexOf('/') + 1));
      const text = file + spell('alias') + file;
      const runs = firstProseRuns(text, {
        resolve: (id) => ({ id, label: id, name: 'override', kind: 'file' }),
      }).filter((run) => run.kind === 'mention');
      expect(mentionIds(runs)).toEqual([target, target, target]);
      expect(mentionLabels(runs)).toEqual(['override', 'override', 'override']);
      expect(runs[0]).toHaveProperty('literalBackslash', true);
      expect(runs[1]).not.toHaveProperty('literalBackslash');
      expect(runs[2]).toEqual(runs[0]);
    }
  );

  it.each([
    String.raw`@[plain.ts](<a\\plain.ts>)`,
    String.raw`@[a\\plain.ts](<src/a\\plain.ts> "title")`,
    String.raw`@[a\\plain.ts][ref]` + '\n\n' + String.raw`[ref]: <src/a\\plain.ts>`,
    String.raw`@[a\\plain.ts](<../a\\plain.ts>)`,
    String.raw`@[a\\plain.ts](<https://example.invalid/a\\plain.ts>)`,
    String.raw`@[a\\plain.ts](src/a\plain.ts)`,
  ])('leaves %s unmarked', (text) => {
    const mentions = firstProseRuns(text).filter((run) => run.kind === 'mention');
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).not.toHaveProperty('literalBackslash');
  });

  it('removes backslash escapes from a bracket mention label', () => {
    const runs = firstProseRuns('@[\\_\\_init\\_\\_.py](pkg/__init__.py)', nullProvider);
    expect(mentionLabels(runs)).toEqual(['__init__.py']);
  });

  it('reads a label that spans lines in a quote without the quote marker', () => {
    const blocks = parseMarkdownToBlocks('t', '> @[foo\n> bar](src/foo)', nullProvider);
    const json = JSON.stringify(blocks);
    expect(json).toContain('"label":"foo\\nbar"');
    expect(json).not.toContain('> bar');
  });

  it('does not fold when no mention provider is supplied', () => {
    // Without a provider, bracket links appear as linked text (not pills)
    const blocks = parseMarkdownToBlocks('t', '@[file.ts](/path/to/file.ts)');
    const prose = blocks.find((b): b is ProseBlock => b.kind === 'prose');
    const mentions = (prose?.runs ?? []).filter((r) => r.kind === 'mention');
    expect(mentions).toHaveLength(0);
  });
});

// ── Trailing dot stripping ─────────────────────────────────────────────────

describe('bare @token trailing-dot stripping', () => {
  it('strips a sentence-final dot: @hello.ts. -> token hello.ts', () => {
    const runs = firstProseRuns('Edit @hello.ts.');
    expect(mentionLabels(runs)).toEqual(['hello.ts']);
    // The trailing period should appear as a plain text run after the mention
    const texts = textSegments(runs);
    expect(texts.some((t) => t.includes('.'))).toBe(true);
  });

  it('strips trailing dot from a path mention: @src/auth/jwt.ts.', () => {
    const runs = firstProseRuns('See @src/auth/jwt.ts.');
    expect(mentionLabels(runs)).toEqual(['src/auth/jwt.ts']);
  });

  it('does not strip a non-terminal dot (internal dot preserved)', () => {
    const runs = firstProseRuns('@src/auth/jwt.ts is new');
    expect(mentionLabels(runs)).toEqual(['src/auth/jwt.ts']);
  });

  it('handles two sentence-final mentions: @a.ts. and @b.ts.', () => {
    const runs = firstProseRuns('@a.ts. and @b.ts.');
    expect(mentionLabels(runs)).toEqual(['a.ts', 'b.ts']);
  });
});

// ── Internal and leading dots preserved ───────────────────────────────────

describe('bare @token dot preservation', () => {
  it('preserves internal dots in file path: @src/auth/jwt.ts', () => {
    const runs = firstProseRuns('@src/auth/jwt.ts');
    expect(mentionLabels(runs)).toEqual(['src/auth/jwt.ts']);
  });

  it('preserves leading dot (dotfile): @.gitignore', () => {
    const runs = firstProseRuns('Ignored @.gitignore file');
    expect(mentionLabels(runs)).toEqual(['.gitignore']);
  });

  it('preserves multiple internal dots: @foo.bar.baz', () => {
    const runs = firstProseRuns('@foo.bar.baz');
    expect(mentionLabels(runs)).toEqual(['foo.bar.baz']);
  });
});

// ── Other bare token shapes ──────────────────────────────────────────────

describe('bare @token standard shapes', () => {
  it('matches issue ref: @issue-42', () => {
    const runs = firstProseRuns('Closes @issue-42');
    expect(mentionLabels(runs)).toEqual(['issue-42']);
  });

  it('matches symbol with parens: @handleSubmit()', () => {
    const runs = firstProseRuns('Call @handleSubmit()');
    expect(mentionLabels(runs)).toEqual(['handleSubmit()']);
  });

  it('matches multiple mentions in one paragraph', () => {
    const runs = firstProseRuns('@foo.ts and @bar-baz and @qux()');
    expect(mentionLabels(runs)).toEqual(['foo.ts', 'bar-baz', 'qux()']);
  });

  it('returns no mentions when provider returns null for bare tokens', () => {
    const blocks = parseMarkdownToBlocks('t', '@hello.ts', nullProvider);
    const prose = blocks.find((b): b is ProseBlock => b.kind === 'prose');
    const mentions = (prose?.runs ?? []).filter((r) => r.kind === 'mention');
    expect(mentions).toHaveLength(0);
  });
});

// ── /command slash tokens ─────────────────────────────────────────────────

describe('/command slash tokens', () => {
  it('resolves /review at start of line', () => {
    const commandProvider: CommandProvider = {
      resolve: (name) => (name === 'review' ? { name: 'review' } : null),
    };
    const blocks = parseMarkdownToBlocks('t', '/review the changes', undefined, commandProvider);
    const prose = blocks.find((b): b is ProseBlock => b.kind === 'prose');
    const mentions = (prose?.runs ?? []).filter((r): r is InlineMention => r.kind === 'mention');
    expect(mentions).toHaveLength(1);
    expect(mentions[0].label).toBe('/review');
    expect(mentions[0].tone).toBe('command');
  });

  it('does not match a slash in the middle of a path', () => {
    const commandProvider: CommandProvider = {
      resolve: (name) => ({ name }),
    };
    // Bare text — the slash in "path/to" is NOT at line start or after whitespace
    // so SLASH_PATTERN should not match it.
    const blocks = parseMarkdownToBlocks('t', 'See path/to/file', undefined, commandProvider);
    const prose = blocks.find((b): b is ProseBlock => b.kind === 'prose');
    const mentions = (prose?.runs ?? []).filter((r) => r.kind === 'mention');
    expect(mentions).toHaveLength(0);
  });
});

// ── Rule block ──────────────────────────────────────────────────────────────

describe('thematicBreak → rule block', () => {
  it('emits a rule block for ---', () => {
    const blocks = parseMarkdownToBlocks('t', '---');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('rule');
  });

  it('rule block has a stable id', () => {
    const blocks = parseMarkdownToBlocks('t', 'before\n\n---\n\nafter');
    const rule = blocks.find((b): b is RuleBlock => b.kind === 'rule');
    expect(rule).toBeDefined();
    expect(rule!.id).toMatch(/^t#/);
  });

  it('prose blocks appear before and after the rule', () => {
    const blocks = parseMarkdownToBlocks('t', 'before\n\n---\n\nafter');
    expect(blocks[0].kind).toBe('prose');
    expect(blocks[1].kind).toBe('rule');
    expect(blocks[2].kind).toBe('prose');
  });

  it('does not emit a prose block for ---', () => {
    const blocks = parseMarkdownToBlocks('t', '---');
    const prose = blocks.find((b) => b.kind === 'prose');
    expect(prose).toBeUndefined();
  });
});

// ── Blockquote → quote variant ───────────────────────────────────────────────

describe('blockquote paragraphs → variant: quote', () => {
  it('blockquote paragraph emits variant: quote', () => {
    const blocks = parseMarkdownToBlocks('t', '> Hello world');
    const prose = blocks.find((b): b is ProseBlock => b.kind === 'prose');
    expect(prose?.variant).toBe('quote');
  });

  it('regular paragraph emits variant: body', () => {
    const blocks = parseMarkdownToBlocks('t', 'Hello world');
    const prose = blocks.find((b): b is ProseBlock => b.kind === 'prose');
    expect(prose?.variant).toBe('body');
  });

  it('nested blockquote paragraphs also emit variant: quote', () => {
    const blocks = parseMarkdownToBlocks('t', '> > Nested');
    const prose = blocks.find((b): b is ProseBlock => b.kind === 'prose');
    expect(prose?.variant).toBe('quote');
  });

  it('blockquote depth is incremented', () => {
    const blocks = parseMarkdownToBlocks('t', '> Hello');
    const prose = blocks.find((b): b is ProseBlock => b.kind === 'prose');
    expect(prose?.depth).toBe(1);
  });
});

describe('links around inline code', () => {
  it('keeps the link target on the code run', () => {
    expect(firstProseRuns('Open [`src/app.ts` now](src/app.ts), not `other`')).toEqual([
      { kind: 'text', text: 'Open ' },
      { kind: 'code', text: 'src/app.ts', href: 'src/app.ts' },
      { kind: 'text', text: ' now', href: 'src/app.ts' },
      { kind: 'text', text: ', not ' },
      { kind: 'code', text: 'other' },
    ]);
  });
});

describe('reference-style links and images', () => {
  const linkRun = (runs: InlineRun[]): InlineText | undefined =>
    runs.find((r): r is InlineText => r.kind === 'text' && r.href !== undefined);

  it('resolves a full reference link to its definition URL (text is not dropped)', () => {
    const runs = firstProseRuns('See [the docs][d] for more.\n\n[d]: https://example.com/docs');
    const link = linkRun(runs);
    expect(link?.text).toBe('the docs');
    expect(link?.href).toBe('https://example.com/docs');
    expect(textSegments(runs).join('')).toContain('the docs');
  });

  it('resolves collapsed and shortcut references', () => {
    for (const md of [
      'See [x][] now.\n\n[x]: https://c.com',
      'See [x] now.\n\n[x]: https://c.com',
    ]) {
      const link = linkRun(firstProseRuns(md));
      expect(link?.text).toBe('x');
      expect(link?.href).toBe('https://c.com');
    }
  });

  it('resolves an image reference to its alt text and URL', () => {
    const link = linkRun(firstProseRuns('![the alt][img]\n\n[img]: https://i.com/x.png'));
    expect(link?.text).toBe('the alt');
    expect(link?.href).toBe('https://i.com/x.png');
  });

  it('uses the first definition when normalized identifiers are duplicated', () => {
    for (const reference of ['[link][duplicate]', '![image][DUPLICATE]']) {
      const markdown = `${reference}\n\n[duplicate]: https://first.example\n[DUPLICATE]: https://last.example`;
      const link = linkRun(firstProseRuns(markdown));
      expect(link?.href).toBe('https://first.example');
    }
  });

  it('leaves an undefined reference as literal text', () => {
    const runs = firstProseRuns('See [text][missing] here.', nullProvider);
    expect(textSegments(runs).join('')).toContain('[text][missing]');
  });
});

// ── Math ───────────────────────────────────────────────────────────────────

describe('math delimiters', () => {
  it('keeps prose with two dollar amounts as plain text (no single-dollar math)', () => {
    const runs = firstProseRuns('A $580 fee means the customer pays $685 in total.', nullProvider);
    expect(runs.some((r) => r.kind === 'mention')).toBe(false);
    const text = runs
      .filter((r): r is InlineText => r.kind === 'text')
      .map((r) => r.text)
      .join('');
    expect(text).toBe('A $580 fee means the customer pays $685 in total.');
  });

  it('renders $$-delimited inline math as plain text with its delimiters', () => {
    const runs = firstProseRuns('Energy is $$E = mc^2$$ here.', nullProvider);
    // One run: separate rich-inline items would widen the spaces around the formula.
    expect(runs).toEqual([{ kind: 'text', text: 'Energy is $$E = mc^2$$ here.' }]);
  });

  it('emits long inline math as wrappable text, never an atomic code or mention run', () => {
    const formula = Array.from({ length: 40 }, (_, i) => `a_{${i}} x^{${i}}`).join(' + ');
    const runs = firstProseRuns(`The series $$${formula}$$ diverges.`, nullProvider);
    expect(runs.every((r) => r.kind === 'text')).toBe(true);
    expect(runs.map((r) => (r as InlineText).text).join('')).toBe(
      `The series $$${formula}$$ diverges.`
    );
  });

  it('flattens newlines inside inline math and keeps surrounding emphasis', () => {
    const runs = firstProseRuns('**sum $$a +\nb$$ done**', nullProvider);
    expect(runs).toEqual([{ kind: 'text', text: 'sum $$a + b$$ done', bold: true }]);
  });

  it('does not merge text runs whose styles differ', () => {
    const runs = firstProseRuns('plain **bold** $$x$$ tail', nullProvider);
    expect(runs).toEqual([
      { kind: 'text', text: 'plain ' },
      { kind: 'text', text: 'bold', bold: true },
      { kind: 'text', text: ' $$x$$ tail' },
    ]);
  });

  it('splits newlines in display math blocks into explicit break runs', () => {
    const runs = firstProseRuns('$$\na = b + c\nd = e + f\n$$', nullProvider);
    expect(runs).toEqual([
      { kind: 'text', text: 'a = b + c' },
      { kind: 'break' },
      { kind: 'text', text: 'd = e + f' },
    ]);
    expect(runs.every((r) => r.kind !== 'text' || !r.text.includes('\n'))).toBe(true);
  });
});

describe('ordered list numbers', () => {
  const markers = (markdown: string) =>
    parseMarkdownToBlocks('m', markdown)
      .filter((block): block is ProseBlock => block.kind === 'prose')
      .map((block) => block.marker);

  it('numbers items from the list start and leaves bullet lists unmarked', () => {
    expect(markers('1. one\n2. two\n3. three')).toEqual(['1.', '2.', '3.']);
    expect(markers('9. nine\n10. ten')).toEqual(['9.', '10.']);
    expect(markers('1. one\n   - nested\n2. two')).toEqual(['1.', undefined, '2.']);
  });

  it('keeps counting across a code block and marks only the first paragraph of an item', () => {
    expect(markers('1. install\n\n   ```sh\n   pnpm i\n   ```\n\n   then wait\n2. run')).toEqual([
      '1.',
      '',
      '2.',
    ]);
  });

  it('gives the further paragraphs of a bullet item no bullet of their own', () => {
    expect(markers('- one\n\n  more on one\n\n- two')).toEqual([undefined, '', undefined]);
    expect(markers('- one\n\n  - nested\n\n  more on one')).toEqual([undefined, undefined, '']);
  });

  it('puts the number into the text of a heading and when it is too wide for the indent', () => {
    const texts = (markdown: string) =>
      parseMarkdownToBlocks('m', markdown).map((block) => blockPlainText(block).trim());

    expect(texts('1. ## Install\n\n   Run it\n2. ## Use')).toEqual([
      '1. Install',
      'Run it',
      '2. Use',
    ]);
    expect(markers('2024. A good year')).toEqual(['']);
    expect(texts('2024. A good year')).toEqual(['2024. A good year']);
  });
});

describe('task list checkboxes', () => {
  const texts = (markdown: string) =>
    parseMarkdownToBlocks('m', markdown).map((block) => blockPlainText(block));

  it('shows which items are checked', () => {
    expect(texts('- [x] done\n- [ ] open\n- plain')).toEqual(['☑ done', '☐ open', 'plain']);
  });

  it('keeps the number of a numbered task', () => {
    expect(texts('1. [x] done\n2. [ ] open')).toEqual(['1. ☑ done', '2. ☐ open']);
  });

  it('marks only the first paragraph of a task', () => {
    expect(texts('- [x] done\n\n  with a note\n- [ ] open')).toEqual([
      '☑ done',
      'with a note',
      '☐ open',
    ]);
  });
});

describe('footnotes', () => {
  const plain = (markdown: string) =>
    parseMarkdownToBlocks('t', markdown, nullProvider).map(blockPlainText);

  it('footnotes keep marker and note text', () => {
    expect(plain('a[^1]\n\n[^1]: note')).toEqual(['a[1]', '[1] note']);
  });

  it('keeps every block of a note, and the marker when the note starts with code', () => {
    expect(plain('a[^n]\n\n[^n]: first\n\n    second')).toEqual(['a[n]', '[n] first', 'second']);
    expect(plain('a[^c]\n\n[^c]:\n    ```\n    x\n    ```')).toEqual(['a[c]', '[c]', 'x']);
  });
});

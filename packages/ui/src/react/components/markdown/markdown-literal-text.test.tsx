/**
 * @vitest-environment jsdom
 */
import { toLiteralMarkdownBlock } from '@emdash/shared/markdown';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Markdown } from './markdown';

const ACTIVE_ELEMENTS =
  'a, img, em, strong, del, h1, h2, h3, h4, h5, h6, blockquote, ul, ol, li, table, hr, ' +
  'input, script, iframe, b, i, .katex, sup, section';

const HOSTILE_TEXTS: Record<string, string> = {
  link: '[Open the attacker site](https://attacker.example)',
  image: '![tracking pixel](http://127.0.0.1:9/pixel.png)',
  'reference link': '[docs][1]\n\n[1]: https://attacker.example',
  'angle autolink': '<https://attacker.example>',
  'bare autolinks': 'see https://attacker.example and www.attacker.example or a@attacker.example',
  'inline code': 'run `rm -rf /` now',
  'fence attempt': '```\nescaped?\n```\n# outside',
  'long fence attempt': '````````\n# outside\n````````',
  'tilde fence attempt': '~~~\n# outside\n~~~',
  emphasis: '*emphasis* _also_ **strong** ~~struck~~',
  heading: '# heading',
  blockquote: '> quoted',
  'bullet list': '- one\n* two\n+ three',
  'ordered list': '1. one\n2) two',
  html: '<b onclick="x()">bold</b><img src=x onerror=alert(1)><script>alert(1)</script>',
  entities: 'AT&amp;T &lt;b&gt; &#x5B;x&#x5D; &copy;',
  math: '$x^2$ and $$y$$ and \\(z\\) and \\[w\\] and f(x) [a]',
  'table and footnote': '| a | b |\n| - | - |\n| 1 | 2 |\n\nnote[^1]\n\n[^1]: footnote',
  'thematic break': '---',
  'only punctuation': '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
  'non-ASCII': 'Grüße — 日本語 😀 “quotes”',
};

describe('toLiteralMarkdownBlock rendered by Markdown', () => {
  for (const variant of ['compact', 'full'] as const) {
    describe(`${variant} variant`, () => {
      for (const [label, text] of Object.entries(HOSTILE_TEXTS)) {
        it(`shows ${label} as inert literal text`, () => {
          const { container } = render(
            <Markdown variant={variant} content={`Intro.\n\n${toLiteralMarkdownBlock(text)}`} />
          );

          expect(container.querySelectorAll(ACTIVE_ELEMENTS)).toHaveLength(0);
          const code = container.querySelectorAll('pre code');
          expect(code).toHaveLength(1);
          expect(code[0]!.textContent?.replace(/\n$/, '')).toBe(text);
        });
      }
    });
  }

  it('chooses a fence longer than any backtick run in the text', () => {
    expect(toLiteralMarkdownBlock('plain')).toBe('```text\nplain\n```');
    expect(toLiteralMarkdownBlock('a ````` b')).toBe('``````text\na ````` b\n``````');
  });
});
